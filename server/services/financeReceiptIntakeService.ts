import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import mongoose from 'mongoose'
import { FinancialAccount, FinanceImport } from '../models/Finance'
import { FinanceChatAgent } from '../models/FinanceChat'
import { FinanceDocument, FinanceDraft } from '../models/FinanceDraft'
import { FinanceReceiptInbox } from '../models/FinanceReceiptIntake'
import { fail, id, ownedAccount, ownedImport } from './financeService'
import { addDocument, readDraft, saveDraft } from './financeDraftService'
import { activeImportRows } from '../../shared/finance-import-overlap.mjs'
import {
  documentDisplayReading,
  documentReading,
  matchDocumentAcrossImports,
  validateDocumentExtraction
} from '../../shared/finance-document-evidence.mjs'
import {
  RECEIPT_INTAKE_DOMAIN_DEFAULT,
  buildIntakeAddress,
  isStrictBase64,
  normalizeIntakeDomain,
  normalizeReceiptFilename,
  parseIntakeRecipient
} from '../../shared/receipt-intake.mjs'

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
const MAX_ATTACHMENTS_PER_EMAIL = 10
const MAX_PENDING_PER_ACCOUNT = 500
const LIVE_EXTRACTION_STATES = ['queued', 'working']
const ALLOWED_SIGNATURES: Record<string, (b: Buffer) => boolean> = {
  'application/pdf': b => b.subarray(0, 5).toString('ascii') === '%PDF-',
  'image/png': b => b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
  'image/jpeg': b => b.length >= 3 && b[0] === 255 && b[1] === 216 && b[2] === 255,
  'image/webp': b => b.length >= 12 && b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP'
}

const sha256Hex = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
const sha256Buf = (value: string) => createHash('sha256').update(value, 'utf8').digest()
const intakeDomain = () => normalizeIntakeDomain(process.env.OMF_RECEIPT_INTAKE_DOMAIN || RECEIPT_INTAKE_DOMAIN_DEFAULT)
const inboxFilePath = (inboxId: string) => path.join(process.env.OMF_DATA_DIR || path.join(os.homedir(), '.ohmyfinance'), 'receipt-inbox', id(inboxId))
const cleanText = (value: unknown, max: number) => String(value ?? '').replace(/[\r\n\x00-\x1f]+/g, ' ').trim().slice(0, max)
const isRefundDocument = (doc: any) => /^(?:refund|credit)[-_.\s]/i.test(String(doc?.name || '')) || /\brefund\b|返金|クレジットノート/i.test(String(doc?.source?.subject || ''))

export function assertIntakeSecret(provided: unknown) {
  const configured = String(process.env.OMF_RECEIPT_INTAKE_SECRET || '').trim()
  if (configured.length < 24) fail(503, 'Receipt intake webhook is not configured.')
  const header = typeof provided === 'string' ? provided.trim() : ''
  if (!header || !timingSafeEqual(sha256Buf(header), sha256Buf(configured))) {
    fail(401, 'Unauthorized receipt intake request.')
  }
}

function publicConfig(account: any) {
  const intake = account?.receiptIntake || {}
  const address = intake.token ? buildIntakeAddress(intake.token, intakeDomain()) : null
  return {
    accountId: String(account._id),
    accountName: account.name,
    enabled: Boolean(intake.enabled && address),
    address,
    rotatedAt: intake.rotatedAt || null,
    lastReceivedAt: intake.lastReceivedAt || null,
    receivedCount: Number(intake.receivedCount || 0)
  }
}

export async function getReceiptIntakeConfig(ownerId: string, accountId: string) {
  await ownedAccount(ownerId, accountId)
  const account: any = await FinancialAccount.findOne({ _id: id(accountId), ownerId })
    .select('+receiptIntake.token +receiptIntake.tokenHash')
    .lean()
  if (!account) fail(404, '口座が見つかりません。')
  return publicConfig(account)
}

export async function updateReceiptIntakeConfig(ownerId: string, accountId: string, body: any) {
  await ownedAccount(ownerId, accountId)
  const account: any = await FinancialAccount.findOne({ _id: id(accountId), ownerId })
    .select('+receiptIntake.token +receiptIntake.tokenHash')
    .lean()
  if (!account) fail(404, '口座が見つかりません。')

  const enabled = typeof body?.enabled === 'boolean' ? body.enabled : Boolean(account.receiptIntake?.enabled)
  const rotate = body?.rotate === true
  const needsToken = rotate || (enabled && !account.receiptIntake?.token)

  const update: Record<string, any> = { 'receiptIntake.enabled': enabled }
  if (needsToken) {
    const token = randomBytes(12).toString('hex')
    update['receiptIntake.token'] = token
    update['receiptIntake.tokenHash'] = sha256Hex(token)
    update['receiptIntake.rotatedAt'] = new Date()
  }

  const updated: any = await FinancialAccount.findOneAndUpdate(
    { _id: id(accountId), ownerId },
    { $set: update },
    { new: true }
  ).select('+receiptIntake.token +receiptIntake.tokenHash').lean()

  return publicConfig(updated)
}

export async function ingestForwardedReceipt(payload: any) {
  const parsed = parseIntakeRecipient(payload?.recipient)
  if (!parsed || parsed.domain !== intakeDomain()) fail(400, 'Invalid receipt intake recipient address.')

  const account: any = await FinancialAccount.findOne({
    'receiptIntake.tokenHash': sha256Hex(parsed.token),
    'receiptIntake.enabled': true,
    active: { $ne: false }
  }).lean()
  if (!account) fail(404, 'Unknown or disabled receipt intake address.')

  const attachments = Array.isArray(payload?.attachments) ? payload.attachments : []
  if (!attachments.length || attachments.length > MAX_ATTACHMENTS_PER_EMAIL) {
    fail(400, `Attachments must be between 1 and ${MAX_ATTACHMENTS_PER_EMAIL}.`)
  }

  const targetAccountId = payload?.scope === 'all' ? null : account._id
  let pendingCount = await FinanceReceiptInbox.countDocuments({
    ownerId: account.ownerId,
    accountId: targetAccountId,
    status: { $in: ['new', 'extracted'] }
  })
  if (pendingCount >= MAX_PENDING_PER_ACCOUNT) {
    fail(429, 'Pending receipt inbox quota exceeded for this card account.')
  }

  const receivedAt = payload?.receivedAt && Number.isFinite(Date.parse(String(payload.receivedAt)))
    ? new Date(String(payload.receivedAt))
    : new Date()
  const source = {
    channel: ['email_forward', 'gmail_backfill', 'upload'].includes(payload?.channel) ? payload.channel : 'email_forward',
    recipient: parsed.address,
    from: cleanText(payload?.from, 250),
    subject: cleanText(payload?.subject, 300),
    messageId: cleanText(payload?.messageId, 200),
    receivedAt
  }

  const results: Array<{ filename: string; status: 'stored' | 'duplicate' | 'rejected'; id?: string; reason?: string }> = []
  let storedCount = 0

  for (const item of attachments) {
    const filename = normalizeReceiptFilename(item?.filename)
    const mimeType = String(item?.mimeType || 'application/pdf').trim().toLowerCase()
    const validator = ALLOWED_SIGNATURES[mimeType]
    if (!validator) {
      results.push({ filename, status: 'rejected', reason: 'unsupported_mime_type' })
      continue
    }
    if (!isStrictBase64(item?.contentBase64)) {
      results.push({ filename, status: 'rejected', reason: 'invalid_base64' })
      continue
    }
    const bytes = Buffer.from(item.contentBase64.replace(/\s+/g, ''), 'base64')
    if (!bytes.length || bytes.length > MAX_ATTACHMENT_BYTES || !validator(bytes)) {
      results.push({ filename, status: 'rejected', reason: 'invalid_file_signature_or_size' })
      continue
    }

    const hash = sha256Hex(bytes)
    const existing: any = await FinanceReceiptInbox.findOne({ ownerId: account.ownerId, accountId: targetAccountId, hash }).select('_id').lean()
    if (existing) {
      results.push({ filename, status: 'duplicate', id: String(existing._id) })
      continue
    }
    if (pendingCount >= MAX_PENDING_PER_ACCOUNT) {
      results.push({ filename, status: 'rejected', reason: 'inbox_quota_exceeded' })
      continue
    }

    const inboxId = new mongoose.Types.ObjectId()
    const target = inboxFilePath(inboxId.toString())
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, bytes, { flag: 'wx', mode: 0o600 })
    try {
      await FinanceReceiptInbox.create({
        _id: inboxId,
        ownerId: account.ownerId,
        ...(account.organizationId ? { organizationId: account.organizationId } : {}),
        accountId: targetAccountId,
        name: filename,
        mimeType,
        size: bytes.length,
        hash,
        kind: 'invoice',
        source,
        status: 'new',
        extraction: { state: 'queued', hash, jobId: randomUUID(), attempts: 0, requestedAt: receivedAt }
      })
      storedCount++
      pendingCount++
      results.push({ filename, status: 'stored', id: inboxId.toString() })
    } catch (error: any) {
      await unlink(target).catch(() => {})
      if (error?.code === 11000) {
        const raced: any = await FinanceReceiptInbox.findOne({ ownerId: account.ownerId, accountId: targetAccountId, hash }).select('_id').lean()
        results.push({ filename, status: 'duplicate', id: raced ? String(raced._id) : undefined })
      } else {
        throw error
      }
    }
  }

  if (storedCount > 0) {
    await FinancialAccount.updateOne(
      { _id: account._id },
      { $set: { 'receiptIntake.lastReceivedAt': receivedAt }, $inc: { 'receiptIntake.receivedCount': storedCount } }
    )
  }

  return { accountId: String(account._id), storedCount, results }
}

async function importContextForAccount(ownerId: string, accountId: string, onlyImportId?: string) {
  const filter: any = { ownerId, accountId: id(accountId) }
  if (onlyImportId) filter._id = id(onlyImportId)
  const batches: any[] = await FinanceImport.find(filter)
    .sort({ downloadedAt: -1, createdAt: -1 })
    .limit(onlyImportId ? 1 : 24)
    .lean()

  const importIds = batches.map(b => b._id)
  const [drafts, attachedDocs]: [any[], any[]] = importIds.length
    ? await Promise.all([
        FinanceDraft.find({ ownerId, importId: { $in: importIds } })
          .select('importId line values.receiptNumber values.trackingNumber')
          .lean(),
        FinanceDocument.find({ ownerId, importId: { $in: importIds } })
          .select('importId line hash')
          .lean()
      ])
    : [[], []]

  const valuesByImportLine: Record<string, Record<number, any>> = {}
  for (const d of drafts) {
    const key = String(d.importId)
    if (!valuesByImportLine[key]) valuesByImportLine[key] = {}
    valuesByImportLine[key][d.line] = d.values || {}
  }

  const attachedHashesByTarget = new Map<string, Set<string>>()
  for (const d of attachedDocs) {
    const targetKey = `${String(d.importId)}:${d.line}`
    if (!attachedHashesByTarget.has(targetKey)) attachedHashesByTarget.set(targetKey, new Set())
    attachedHashesByTarget.get(targetKey)!.add(d.hash)
  }

  const imports = batches.map(b => ({ importId: String(b._id), rows: activeImportRows(b) }))
  return { imports, valuesByImportLine, attachedHashesByTarget }
}

function publicInboxItem(doc: any, matches: any[] = [], connected = false) {
  return {
    id: String(doc._id),
    accountId: doc.accountId ? String(doc.accountId) : null,
    name: doc.name,
    mimeType: doc.mimeType,
    size: doc.size,
    hash: doc.hash,
    kind: doc.kind,
    status: doc.status,
    source: doc.source || null,
    reading: documentDisplayReading(doc),
    matches,
    connected,
    attached: doc.attached
      ? {
          importId: String(doc.attached.importId),
          line: doc.attached.line,
          documentId: String(doc.attached.documentId),
          record: doc.attached.record,
          confirmedAt: doc.attached.confirmedAt
        }
      : null,
    createdAt: doc.createdAt
  }
}

export async function listReceiptInbox(ownerId: string, accountId: string, options: { status?: string; importId?: string } = {}) {
  await ownedAccount(ownerId, accountId)
  const filter: any = { ownerId, $or: [{ accountId: id(accountId) }, { accountId: null }] }
  if (options.status && ['new', 'extracted', 'attached', 'ignored'].includes(options.status)) {
    filter.status = options.status
  } else {
    filter.status = { $ne: 'ignored' }
  }

  const [docs, ctx, connected]: [any[], any, boolean] = await Promise.all([
    FinanceReceiptInbox.find(filter).sort({ createdAt: -1 }).limit(100).lean(),
    importContextForAccount(ownerId, accountId, options.importId),
    FinanceChatAgent.exists({ ownerId, accountIds: id(accountId), documentEnabled: true, enabled: true, revokedAt: null, lastSeenAt: { $gt: new Date(Date.now() - 65000) } }).then(Boolean)
  ])

  const rawItems = docs
    .map(doc => {
      const reading = documentDisplayReading(doc)
      const matches = matchDocumentAcrossImports(reading, ctx.imports, ctx.valuesByImportLine, { isRefund: isRefundDocument(doc) })
      return { doc, reading, matches }
    })
    // For catch-all (accountId: null) receipts that finished reading, show them on the card(s) where they have a match
    .filter(({ doc, reading, matches }) => {
      if (doc.accountId) return true
      if (reading.state !== 'ready') return true
      return matches.some((m: any) => m.matches.length > 0)
    })

  // Count competing unattached inbox claims per (importId, line) so distinct invoices don't all look like sole candidates
  const exactClaimCount = new Map<string, number>()
  for (const { doc, matches } of rawItems) {
    if (doc.status === 'attached' || doc.status === 'ignored') continue
    for (const rec of matches) {
      for (const m of rec.matches) {
        if (!m.exact) continue
        const targetKey = `${m.importId}:${m.line}`
        exactClaimCount.set(targetKey, (exactClaimCount.get(targetKey) || 0) + 1)
      }
    }
  }

  return {
    items: rawItems.map(({ doc, matches }) => {
      const adjusted = matches.map((rec: any) => {
        if (rec.status !== 'candidate') return rec
        const exactMatch = rec.matches.find((m: any) => m.exact)
        if (!exactMatch) return rec
        const targetKey = `${exactMatch.importId}:${exactMatch.line}`
        const existingHashes = ctx.attachedHashesByTarget.get(targetKey)
        const otherDocAttached = Boolean(existingHashes && [...existingHashes].some(h => h !== doc.hash))
        const competingClaims = (exactClaimCount.get(targetKey) || 0) > 1
        if (otherDocAttached || competingClaims) {
          return { ...rec, status: competingClaims ? 'ambiguous' : 'review' }
        }
        return rec
      })
      return publicInboxItem(doc, adjusted, connected)
    })
  }
}

export async function downloadReceiptInboxFile(ownerId: string, inboxId: string) {
  const doc: any = await FinanceReceiptInbox.findOne({ _id: id(inboxId), ownerId }).lean()
  if (!doc) fail(404, '受信書類が見つかりません。')
  const bytes = await readFile(inboxFilePath(inboxId))
  if (sha256Hex(bytes) !== doc.hash) fail(409, '受信書類の整合性を確認できません。')
  return { doc, bytes }
}

export async function queueInboxExtraction(ownerId: string, inboxId: string, body: any) {
  const doc: any = await FinanceReceiptInbox.findOne({ _id: id(inboxId), ownerId }).lean()
  if (!doc) fail(404, '受信書類が見つかりません。')
  if (doc.accountId) await ownedAccount(ownerId, String(doc.accountId))
  if (body?.hash !== doc.hash) fail(409, '受信書類を再読込してください。')
  if (doc.status === 'ignored') fail(409, '無視済みの書類は読み取りできません。')
  if (['ready', ...LIVE_EXTRACTION_STATES].includes(documentReading(doc).state)) {
    return publicInboxItem(doc)
  }
  const connected = await FinanceChatAgent.exists({
    ownerId,
    ...(doc.accountId ? { accountIds: doc.accountId } : {}),
    documentEnabled: true,
    enabled: true,
    revokedAt: null,
    lastSeenAt: { $gt: new Date(Date.now() - 65000) }
  })
  if (!connected) fail(409, '書類の読み取りに接続できません。')
  if (await FinanceReceiptInbox.countDocuments({ ownerId, 'extraction.state': { $in: LIVE_EXTRACTION_STATES } }) >= 3) {
    fail(409, '読み取り中の書類が完了してから追加してください。')
  }
  const extraction = { state: 'queued', hash: doc.hash, jobId: randomUUID(), attempts: 0, requestedAt: new Date() }
  const r = await FinanceReceiptInbox.updateOne(
    { _id: doc._id, ownerId, hash: doc.hash, status: { $in: ['new', 'extracted'] }, ...(doc.extraction ? { 'extraction.jobId': doc.extraction.jobId } : { extraction: { $exists: false } }) },
    { $set: { extraction } }
  )
  if (!r.matchedCount) fail(409, '読み取り状況が変わりました。')
  const updated: any = await FinanceReceiptInbox.findOne({ _id: doc._id, ownerId }).lean()
  return publicInboxItem(updated, [], true)
}

function workerScope(agent: any) {
  if (!agent.documentEnabled) fail(403, 'Document capability required')
  return { ownerId: agent.ownerId, $or: [{ accountId: { $in: agent.accountIds } }, { accountId: null }] }
}

const workerJobFilter = (agent: any, inboxId: string, lease: any) => {
  if (typeof lease !== 'string' || lease.length > 100) fail(400, 'Invalid lease')
  return { ...workerScope(agent), _id: id(inboxId), 'extraction.state': 'working', 'extraction.agentId': agent._id, 'extraction.lease': lease, 'extraction.leaseUntil': { $gt: new Date() } }
}

export async function claimInboxDocument(agent: any) {
  const scope = workerScope(agent), now = new Date()
  await FinanceReceiptInbox.updateMany(
    { ...scope, 'extraction.state': 'working', 'extraction.leaseUntil': { $lte: now }, 'extraction.attempts': { $gte: 2 } },
    { $set: { 'extraction.state': 'failed' }, $unset: { 'extraction.lease': '', 'extraction.leaseUntil': '' } }
  )
  const lease = randomUUID()
  const doc: any = await FinanceReceiptInbox.findOneAndUpdate(
    { ...scope, status: { $in: ['new', 'extracted'] }, $or: [{ 'extraction.state': 'queued' }, { 'extraction.state': 'working', 'extraction.leaseUntil': { $lte: now }, 'extraction.attempts': { $lt: 2 } }] },
    { $set: { 'extraction.state': 'working', 'extraction.lease': lease, 'extraction.leaseUntil': new Date(Date.now() + 120000), 'extraction.agentId': agent._id }, $inc: { 'extraction.attempts': 1 } },
    { new: true, sort: { 'extraction.requestedAt': 1 } }
  ).lean()
  return { job: doc ? { id: String(doc._id), lease, hash: doc.hash, mimeType: doc.mimeType, size: doc.size } : null }
}

export async function workerInboxDocument(agent: any, inboxId: string, lease: any) {
  const doc: any = await FinanceReceiptInbox.findOne(workerJobFilter(agent, inboxId, lease)).lean()
  if (!doc || doc.extraction.hash !== doc.hash) fail(409, '読み取り対象が変わりました。')
  return downloadReceiptInboxFile(String(agent.ownerId), inboxId)
}

export async function finishInboxDocument(agent: any, inboxId: string, body: any) {
  const filter = workerJobFilter(agent, inboxId, body?.lease)
  const doc: any = await FinanceReceiptInbox.findOne(filter).lean()
  if (!doc || doc.hash !== body?.hash || doc.extraction.hash !== doc.hash) fail(409, '読み取り対象が変わりました。')
  let result: any
  if (body?.failed !== true) {
    try { result = validateDocumentExtraction(body.result) }
    catch { fail(400, '書類の読み取り根拠を確認できません。') }
  }
  // Preserve attached/ignored status atomically: only promote 'new' -> 'extracted'
  const updateResult = await FinanceReceiptInbox.updateOne(
    { ...filter, hash: doc.hash },
    {
      $set: {
        'extraction.state': result ? 'ready' : 'failed',
        ...(result ? { 'extraction.result': result, 'extraction.completedAt': new Date(), 'extraction.processor': 'claude-vision' } : {})
      },
      $unset: { 'extraction.lease': '', 'extraction.leaseUntil': '' }
    }
  )
  if (!updateResult.matchedCount) fail(409, '読み取りが更新されました。')
  if (result) {
    await FinanceReceiptInbox.updateOne({ _id: doc._id, ownerId: agent.ownerId, status: 'new' }, { $set: { status: 'extracted' } })
  }
  return { success: true }
}

export async function attachReceiptInboxItem(ownerId: string, inboxId: string, body: any) {
  const doc: any = await FinanceReceiptInbox.findOne({ _id: id(inboxId), ownerId }).lean()
  if (!doc) fail(404, '受信書類が見つかりません。')
  if (doc.status === 'ignored' || doc.status === 'attached') {
    fail(409, 'この受信書類は既に処理済みです。')
  }
  if (doc.hash !== body?.hash || body?.confirm !== true || !body?.importId || !Number.isSafeInteger(body?.line)) {
    fail(400, '書類と関連付ける明細を確認してください。')
  }
  const reading = documentDisplayReading(doc)
  if (reading.state !== 'ready') fail(409, '書類の読み取りが完了していません。')
  if (body?.extractionJobId !== undefined && body.extractionJobId !== reading.jobId) {
    fail(409, '書類の読み取り結果が更新されました。再読込して確認してください。')
  }

  let targetAccountId = doc.accountId ? String(doc.accountId) : null
  if (!targetAccountId) {
    const batch = await ownedImport(ownerId, String(body.importId))
    targetAccountId = String(batch.accountId)
  }
  const { imports, valuesByImportLine } = await importContextForAccount(ownerId, targetAccountId, String(body.importId))
  const matches = matchDocumentAcrossImports(reading, imports, valuesByImportLine, { isRefund: isRefundDocument(doc) })
  const recordIndex = Number.isSafeInteger(body?.record) ? body.record : 0
  const matched = matches.find((m: any) => m.record === recordIndex)
  if (!matched?.matches.some((m: any) => m.importId === String(body.importId) && m.line === body.line)) {
    fail(409, 'この明細への一致根拠がありません。')
  }

  let draft = await readDraft(ownerId, String(body.importId), body.line)
  if (draft.locked || draft.revision !== body.revision || draft.key !== body.key || draft.sourceHash !== body.sourceHash) {
    fail(409, '明細が更新されています。')
  }

  const extractionPayload = doc.extraction?.state === 'ready' && doc.extraction?.result
    ? {
        extraction: {
          state: 'ready',
          hash: doc.hash,
          jobId: randomUUID(),
          result: doc.extraction.result,
          completedAt: doc.extraction.completedAt || new Date(),
          processor: doc.extraction.processor || 'receipt-inbox'
        },
        selectedRecord: { index: recordIndex, confirmedAt: new Date(), sourceInboxId: inboxId }
      }
    : null

  const existing: any = await FinanceDocument.findOne({
    ownerId,
    importId: id(String(body.importId)),
    line: body.line,
    hash: doc.hash
  }).lean()
  if (existing) {
    if (extractionPayload && (!existing.extraction || existing.extraction.state !== 'ready')) {
      await FinanceDocument.updateOne({ _id: existing._id, ownerId, hash: doc.hash }, { $set: extractionPayload })
    }
    const claimed = await FinanceReceiptInbox.updateOne(
      { _id: doc._id, ownerId, hash: doc.hash, status: { $in: ['new', 'extracted'] } },
      { $set: { status: 'attached', attached: { importId: id(String(body.importId)), line: body.line, documentId: existing._id, record: recordIndex, confirmedAt: new Date() } } }
    )
    if (!claimed.matchedCount) fail(409, 'この受信書類は既に処理済みです。')
    return { documentId: String(existing._id), alreadyAttached: true }
  }

  if (!draft.revision) {
    draft = await saveDraft(ownerId, String(body.importId), body.line, {
      revision: 0,
      key: draft.key,
      sourceHash: draft.sourceHash,
      values: draft.values,
      remember: [],
      confirm: false
    })
  }

  const { bytes } = await downloadReceiptInboxFile(ownerId, inboxId)
  const before = new Set(draft.documents.map((d: any) => d.id))
  const after = await addDocument(
    ownerId,
    String(body.importId),
    body.line,
    { revision: draft.revision, key: draft.key, sourceHash: draft.sourceHash, kind: doc.kind, name: doc.name },
    bytes,
    doc.mimeType
  )
  const added = after.documents.find((d: any) => !before.has(d.id))
  if (!added) fail(409, '関連付けを再確認してください。')

  if (extractionPayload) {
    await FinanceDocument.updateOne({ _id: added.id, ownerId, hash: doc.hash }, { $set: extractionPayload })
  }

  const claimed = await FinanceReceiptInbox.updateOne(
    { _id: doc._id, ownerId, hash: doc.hash, status: { $in: ['new', 'extracted'] } },
    { $set: { status: 'attached', attached: { importId: id(String(body.importId)), line: body.line, documentId: id(added.id), record: recordIndex, confirmedAt: new Date() } } }
  )
  if (!claimed.matchedCount) fail(409, 'この受信書類は既に処理済みです。')

  return { documentId: added.id, alreadyAttached: false }
}

export async function ignoreReceiptInboxItem(ownerId: string, inboxId: string) {
  const updated: any = await FinanceReceiptInbox.findOneAndUpdate(
    { _id: id(inboxId), ownerId, status: { $in: ['new', 'extracted'] } },
    { $set: { status: 'ignored' } },
    { new: true }
  ).lean()
  if (!updated) fail(404, '受信書類が見つからないか、既に添付済みです。')
  return { id: String(updated._id), status: updated.status }
}

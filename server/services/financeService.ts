import { replaceCardJob } from './financeAccountHealth'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, writeFile, readFile, link, unlink } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import mongoose from 'mongoose'
import { createError, getHeader, type H3Event } from 'h3'
import { ensureConnection } from '../config/database'
import { requireAuth } from '../middleware/auth'
import UserModel, { type IUser } from '../models/User'
import TransactionModel, { type ITransaction } from '../models/Transaction'
import AccountCategoryModel, { type IAccountCategory } from '../models/AccountCategory'
import { FinancialAccount, FinanceCollector, FinanceImport, FinanceEntry, initializeFinance } from '../models/Finance'
import { digest, MAX_BYTES } from '../../shared/amex.mjs'
import { parseCardImport, type CardRow } from '../../shared/card-import.mjs'
import { aplusPeriod } from '../../shared/aplus.mjs'
import { isPending, isFinalStatement } from '../../shared/finance-pending.mjs'

import { FinanceDraft } from '../models/FinanceDraft'
import { verifyPostingCompany, claimPostingCompany, insertCompanyPosting } from './financeCompanyPostingService'
import { reconcileBill, importEvidence, importCalendarEligible, RETRY_IMPORT_STATES } from './financeBillService'
import { mappingRows } from '../../shared/finance-mapping.mjs'
import { buildPagedSourceReferences, sourceReferenceGroups, sourceReferenceAt, verifySourceReferenceTarget, activeImportRows, forecastResolutions, resolutionTargetEligible } from '../../shared/finance-import-overlap.mjs'

const User = UserModel as mongoose.Model<IUser>
const Transaction = TransactionModel as mongoose.Model<ITransaction>
const AccountCategory = AccountCategoryModel as mongoose.Model<IAccountCategory>

export const fail: (statusCode: number, message: string, code?: string) => never = (statusCode, message, code) => { throw createError({ statusCode, statusMessage: /[^\x20-\x7e]/.test(message) ? 'Finance request failed' : message, data: { message, ...(code ? { code } : {}) } }) }
export function id(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f\d]{24}$/i.test(value)) fail(400, 'Invalid identifier')
  return value as string
}
export async function ready() { await ensureConnection(); await initializeFinance() }
export async function financeUser(event: H3Event) {
  const auth = requireAuth(event)
  await ready()
  if (!mongoose.isValidObjectId(auth.userId) || !await User.exists({ _id: auth.userId })) fail(401, 'User unavailable')
  return auth.userId
}
export async function financeDevice(event: H3Event): Promise<any> {
  const token = getHeader(event, 'authorization')?.replace(/^Bearer /, '') || ''
  if (!/^omfc_[a-f\d]{64}$/.test(token)) fail(401, 'Collector authorization required')
  await ready()
  const device: any = await FinanceCollector.findOne({ tokenHash: digest(token), revokedAt: null }).lean()
  if (!device || !await User.exists({ _id: device.ownerId })) fail(401, 'Collector unavailable')
  await FinanceCollector.updateOne({ _id: device._id, revokedAt: null }, { $set: { lastSeenAt: new Date() } })
  return device
}
export async function ownedAccount(ownerId: string, accountId: string): Promise<any> {
  const account: any = await FinancialAccount.findOne({ _id: id(accountId), ownerId }).lean()
  if (!account) fail(404, 'Account not found')
  return account
}
export async function ownedImport(ownerId: string, importId: string): Promise<any> {
  const batch: any = await FinanceImport.findOne({ _id: id(importId), ownerId }).lean()
  if (!batch) fail(404, 'Import not found')
  return batch
}
export function fiscalPeriodInput(value: any): { start: string; end: string } {
  try { return aplusPeriod({ kind: 'statement', statementMonth: '2000-01', fiscalStart: value?.start ?? '', fiscalEnd: value?.end ?? '' }).fiscalPeriod! }
  catch { return fail(400, '会計期間の開始日と終了日を確認してください。') }
}
// An existing owner-selected import is the initial setting for accounts created before this option existed.
// Never derive an accounting year from the statement month or today's date.
export async function accountFiscalPeriod(ownerId: string, account: any) {
  if (account.provider !== 'aplus') return null
  if (account.accounting?.fiscalPeriod) return fiscalPeriodInput(account.accounting.fiscalPeriod)
  const prior: any = await FinanceImport.findOne({ ownerId, accountId: account._id, provider: 'aplus', 'period.fiscalPeriod': { $exists: true } }).sort({ createdAt: -1, _id: -1 }).select('period').lean()
  return prior?.period?.fiscalPeriod ? fiscalPeriodInput(prior.period.fiscalPeriod) : null
}
export async function collectorImportMetadata(ownerId: string, account: any, bytes: Buffer, metadata: any) {
  if (account.provider !== 'aplus') return metadata
  // A lost acknowledgement can be retried after the owner changes the active year. Preserve the already archived file's
  // fiscal classification, while the normal duplicate checks still verify its kind, statement month and totals.
  const prior: any = await FinanceImport.findOne({ ownerId, accountId: account._id, hash: digest(bytes) }).select('period').lean()
  const fiscal = prior ? prior.period?.fiscalPeriod : await accountFiscalPeriod(ownerId, account)
  const { fiscalStart: _start, fiscalEnd: _end, ...source } = metadata
  return { ...source, ...(fiscal ? { fiscalStart: fiscal.start, fiscalEnd: fiscal.end } : {}) }
}
export function parseFinanceImport(bytes: Buffer, account: any, metadata: any) {
  if (account.provider !== 'aplus' || metadata.kind !== 'pending' || (metadata.fiscalStart === undefined && metadata.fiscalEnd === undefined)) return parseCardImport(bytes, account, metadata)
  // Pending pages can straddle the year end. Retain the whole capture and flag its outside-year rows instead of rejecting
  // every download until those purchases leave the page. Pending sources remain unpostable until final reconciliation.
  const fiscal = fiscalPeriodInput({ start: metadata.fiscalStart, end: metadata.fiscalEnd })
  const { fiscalStart: _start, fiscalEnd: _end, ...source } = metadata
  const parsed = parseCardImport(bytes, account, source)
  parsed.period = { ...parsed.period, fiscalPeriod: fiscal }
  for (const row of parsed.rows as any[]) if (row.purchaseDate && (row.purchaseDate < fiscal.start || row.purchaseDate > fiscal.end)) {
    if (row.kind === 'expense') row.kind = 'statement_review'
    row.sourceReviewReason = [row.sourceReviewReason, '元の利用日が対象の会計期間外です。返金などは別途確認してください。'].filter(Boolean).join(' ')
  }
  return parsed
}
export function accountInput(body: any) {
  if (!body || typeof body.name !== 'string' || !body.name.trim() || body.name.length > 100) fail(400, 'Account name required')
  const provider = body.provider ?? 'amex'
  if (!['amex', 'aplus'].includes(provider)) fail(400, 'Unsupported card provider')
  if (!Array.isArray(body.cardIdentifiers)) fail(400, 'Card identifiers must be an array')
  const cards = [...new Set<string>(body.cardIdentifiers)], pattern = provider === 'aplus' ? /^\d{4}$/ : /^\d{5}$/
  if (!cards.length || cards.length > 30 || cards.some(v => typeof v !== 'string' || !pattern.test(v))) fail(400, provider === 'aplus' ? 'Use the four-digit card suffixes from the Aplus CSV' : 'Use the five-digit card identifiers from the Amex CSV')
  const email = (v: unknown) => typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) && v.length < 255
  if (provider === 'amex' && (!email(body.otpRecipient) || !email(body.otpMailbox))) fail(400, 'OTP email addresses required')
  if (!cards.includes(body.primaryCard)) fail(400, 'Primary card must be registered')
  const otpRecipient = provider === 'amex' ? body.otpRecipient.toLowerCase() : null, otpMailbox = provider === 'amex' ? body.otpMailbox.toLowerCase() : null
  return { name: body.name.trim(), provider, cardIdentifiers: cards, primaryCard: body.primaryCard, otpRecipient, otpMailbox, forwarded: otpRecipient !== otpMailbox }
}
// Collector name and account-identifier validation, shared with the downloader's initial Connect approval. Ownership,
// activation and provider scope are checked by each caller against its own owner; this validates shape only.
export function collectorInput(body: any) {
  if (typeof body?.name !== 'string' || !body.name.trim() || body.name.length > 100 || !Array.isArray(body.accountIds) || !body.accountIds.length || body.accountIds.length > 30) fail(400, 'Collector name and accounts required')
  return { name: body.name.trim(), accountIds: [...new Set<string>(body.accountIds.map(id))] }
}
export async function createCollector(ownerId: string, body: any) {
  const { name, accountIds } = collectorInput(body)
  if (await FinancialAccount.countDocuments({ ownerId, _id: { $in: accountIds }, active: true, provider: { $in: ['amex', 'aplus'] } }) !== accountIds.length) fail(400, 'Unknown account')
  const token = `omfc_${randomBytes(32).toString('hex')}`
  const device = await FinanceCollector.create({ ownerId, name, tokenHash: digest(token), accountIds })
  return { id: device._id.toString(), token }
}
// Automatic Aplus collection (plan omf-auto-sync-build-20261014 §2 A2).
export function autoSyncInput(body: any): { enabled: boolean; hour: number } {
  if (!body || typeof body !== 'object' || typeof body.enabled !== 'boolean' || !Number.isInteger(body.hour) || body.hour < 0 || body.hour > 23) fail(400, '自動取得の時刻は0〜23で指定してください')
  return { enabled: body.enabled, hour: body.hour }
}
// The capability a collector declares in its card claim ({capabilities:[...]}, collector/statement.mjs RECENT_CAPABILITY) to receive a recent Amex job; an older collector sends {}.
export const AMEX_RECENT_CAPABILITY = 'amex-recent-v1'
const RECENT_UNSUPPORTED = 'この口座の取得用PCが未請求（仮）の取得に対応していることを確認できません。ダウンローダーを更新・起動してから、もう一度お試しください。'
/** What a claim body declares: only the known capability, so a body can store nothing else. */
export function claimCapabilities(body: any): string[] { return Array.isArray(body?.capabilities) && body.capabilities.includes(AMEX_RECENT_CAPABILITY) ? [AMEX_RECENT_CAPABILITY] : [] }
/** The owner's sync request: no source is the closed statement, as ever; the one other word is recent, on an Amex account. */
export function syncSource(account: any, body: any): 'statement' | 'recent' {
  const source = body?.source ?? 'statement'
  if (source !== 'statement' && source !== 'recent') fail(400, 'Unknown synchronization source')
  if (source === 'recent' && (account.provider || 'amex') !== 'amex') fail(400, 'Recent activity is available for Amex accounts only')
  return source
}
// The manual 確定明細を取得 enqueue, moved verbatim from the route: same collector check, filter, $set/$unset and 409s. An owner Navi
// action passes its trusted internal journal operation: its id and the queued jobId are recorded in the SAME atomic enqueue
// (jobOperation), so a lost reply is reconciled from the account, never re-queued blindly. The page button and the bill notice pass none.
// Case omf-amex-recent-activity-20261102: `source: 'recent'` is the owner's explicit current-activity request (syncSource). Everything else is a closed job, and clears any earlier source in the
// same write, so a recent job can never leak into the schedule, Navi or a notice. guard:recent-needs-capable-collector — a recent job is queued only for a PC that declared it in its own claim:
// no older collector can claim it, and a queued job it could never run would hold the account's closed jobs behind it.
export async function queueSync(ownerId: string, account: any, operation?: { operationId: string } | null, { source = 'statement' }: { source?: 'statement' | 'recent' } = {}) {
  if (!await FinanceCollector.exists({ ownerId, accountIds: account._id, revokedAt: null })) fail(409, 'Pair a collector for this account first')
  const recent = source === 'recent'
  if (recent && !await FinanceCollector.exists({ ownerId, accountIds: account._id, revokedAt: null, capabilities: AMEX_RECENT_CAPABILITY })) fail(409, RECENT_UNSUPPORTED)
  const jobId = randomUUID(), requestedAt = new Date()
  const updated = await replaceCardJob({ _id: account._id, ownerId, active: true, $or: [{ jobState: { $nin: ['queued','running','verification_required'] } }, { jobLeaseUntil: { $lt: new Date() }, jobState: { $ne: 'queued' } }] }, { $set: { jobId, jobState: 'queued', jobRequestedAt: requestedAt, lastMessage: 'Waiting for collector', ...(recent ? { jobSource: 'recent' } : {}), ...(operation ? { jobOperation: { operationId: operation.operationId, jobId, at: requestedAt } } : {}) }, $unset: { aplusCancelledDispatches: '', jobLeaseUntil: '', jobDeviceId: '', ...(recent ? {} : { jobSource: '' }) } })
  if (!updated) fail(409, 'A synchronization is already queued or running')
  return updated
}
// The automatic-collection setting write, shared by the native settings route and the owner Navi action: the same input rule, dotted
// paths so the schedule's own lastQueuedDay is kept. An owner Navi action's operation is recorded in the same write. `providers` is the
// caller's explicit allowlist: Aplus only by default (the owner Navi action passes none); the native settings route opts into
// AUTO_SYNC_PROVIDERS (plan omf-card-handover-20261030) so an Amex account's daily setting is saved from the カード連携 page only.
export async function saveAutoSync(ownerId: string, account: any, body: any, operation?: { operationId: string } | null, { providers = ['aplus'] }: { providers?: readonly string[] } = {}) {
  if (!providers.includes(account.provider)) fail(400, providers.includes('amex') ? 'Amex or Aplus account required' : 'Aplus account required') // guard:auto-sync-providers
  const input = autoSyncInput(body)
  await FinancialAccount.updateOne({ _id: account._id, ownerId }, [{ $set: {
    'autoSync.enabled': input.enabled, 'autoSync.hour': input.hour,
    'autoSync.enabledSince': input.enabled
      ? { $cond: ['$autoSync.enabled', { $ifNull: ['$autoSync.enabledSince', '$$REMOVE'] }, '$$NOW'] }
      : '$$REMOVE',
    ...(operation ? { autoSyncOperation: { $literal: { operationId: operation.operationId, enabled: input.enabled, hour: input.hour, at: new Date() } } } : {}),
  } }])
  return { autoSync: input }
}
// The card providers the daily schedule may queue (plan omf-card-handover-20261030), exactly the providers the collector claim
// serves: Aplus (finalized statements and the unbilled page) and Amex (the latest CLOSED statement only; Amex recent activity is
// only ever the owner's explicit manual request, never scheduled). The scheduler's pre-filter, the atomic enqueue below and the native settings route read this one list; the owner Navi
// action keeps saveAutoSync's Aplus-only default. Amex settings stay off until the person turns them on, so an Amex account is queued
// only once its setting is on.
export const AUTO_SYNC_PROVIDERS: readonly string[] = Object.freeze(['amex', 'aplus'])
// The scheduled enqueue: ONE atomic write whose filter carries every eligibility predicate at write time — the account is
// still an active Amex or Aplus account with 自動取得 on, its hour has passed, it was not queued today, no job is queued or running,
// and no job was attempted today (a manual claim sets lastAttemptAt). A disable, a later hour or a manual job between the
// scan and this write makes it a no-op; two schedulers cannot both pass lastQueuedDay ≠ day. A running job with an expired
// lease is NOT re-queued (a re-claim continues the same jobId). Returns the queued document or null, never 409.
export async function queueScheduledSync(account: any, { day, hour, dayStartUtc, now = new Date() }: { day: string; hour: number; dayStartUtc: Date; now?: Date }) {
  const jobId = randomUUID()
  return replaceCardJob({ _id: account._id, provider: { $in: [...AUTO_SYNC_PROVIDERS] }, active: true, 'autoSync.enabled': true, 'autoSync.hour': { $lte: hour }, 'autoSync.lastQueuedDay': { $ne: day }, jobState: { $nin: ['queued','running','verification_required'] }, $or: [{ lastAttemptAt: { $exists: false } }, { lastAttemptAt: { $lt: dayStartUtc } }] }, { $set: { jobId, jobState: 'queued', jobRequestedAt: now, lastMessage: '自動取得を予約しました', 'autoSync.lastQueuedDay': day, 'autoSync.lastQueuedJobId': jobId }, $unset: { aplusCancelledDispatches: '', jobLeaseUntil: '', jobDeviceId: '', jobSource: '' } }) // guard:schedule-providers-atomic
}
export async function csvBody(event: H3Event, tooLargeCode?: string): Promise<Buffer> {
  if (Number(getHeader(event, 'content-length') || 0) > MAX_BYTES) fail(413, 'CSV exceeds 5MB', tooLargeCode)
  const chunks: Buffer[] = []; let length = 0
  for await (const data of event.node.req) { const chunk = Buffer.from(data); length += chunk.length; if (length > MAX_BYTES) fail(413, 'CSV exceeds 5MB', tooLargeCode); chunks.push(chunk) }
  return Buffer.concat(chunks)
}
function archivePath(hash: string) {
  if (!/^[a-f\d]{64}$/.test(hash)) fail(400, 'Invalid file hash')
  return path.join(process.env.OMF_DATA_DIR || path.join(os.homedir(), '.ohmyfinance'), 'imports', hash.slice(0, 2), `${hash}.csv`)
}
export async function originalFile(batch: any) { return readFile(archivePath(batch.hash)) }
const referenceFields = 'ownerId accountId hash rows sourceReferences period provider sourceStatus finalization forecastResolutions'
const historyBatchSize = 4

export async function importSourceReferences(batch: any) {
  const invalid = () => fail(409, 'Original import references changed; review the source files before continuing')
  const groups = (() => { try { return sourceReferenceGroups(batch) } catch { return invalid() } })()
  const byId = new Map<string, {group: typeof groups[number], target: typeof groups[number]['targets'][number]}[]>()
  for (const group of groups) for (const target of group.targets) {
    const list = byId.get(target.importId) || []
    list.push({group,target})
    byId.set(target.importId, list)
  }
  const periods = new Map<string, any>(), ids = [...byId.keys()]
  for (let offset = 0; offset < ids.length; offset += historyBatchSize) {
    const selected = ids.slice(offset, offset + historyBatchSize)
    const targets: any[] = await FinanceImport.find({ ownerId: batch.ownerId, accountId: batch.accountId, _id: { $in: selected } }).select(referenceFields).lean()
    if (targets.length !== selected.length) invalid()
    for (const prior of targets) {
      const id = String(prior._id)
      try { for (const {group,target} of byId.get(id)!) verifySourceReferenceTarget(batch, group, target, prior) }
      catch { invalid() }
      periods.set(id,prior.period)
    }
  }
  return groups.map(group => ({ ...group, description: batch.rows.find((r: any) => group.lines.includes(r.line)).description,
    targets: group.targets.map(t => ({ ...t, period: periods.get(t.importId) })) }))
}
export function assertEditableImportRow(batch: any, line: number) {
  let reference
  try { reference = sourceReferenceAt(batch, line) } catch { fail(409, 'Import source references are invalid') }
  if (reference) fail(409, 'This source group is already in an earlier import; open its original mapping')
}
// Keep drafts, purchase links and documents on their original working rows.
// Precedence per line (plan omf-aplus-reconciliation-resolution-20261104 S3/R2): a strong review (a pending_purchase or fingerprint group
// that disputes count, amount or month) → an exact finalized source (a statement's existing_import group, including the owner's billed
// resolution) → the owner's closed record → a weak candidate review (a same-card row that might be a changed form) → pending. Every
// finalized source carries the paired statement row (`source.row`: the confirmed date, merchant and amount — equal to the forecast's for
// an exact match) and every review group its candidate rows; a closed line a statement later matches exactly is finalized with the
// record marked superseded (READBACK B1). Plan omf-aplus-statement-payment-review-20261105: a row view also carries the original purchase
// and payment amounts and the issuer's review reason as stored (a blank payment field stays null); each candidate row says whether the
// shared eligibility would accept it as this line's explicit pairing (`pairable`, the same rule the writer applies); and a billed pairing
// whose statement row is a statement_review row stays `review` WITH its confirmed source — the owner confirmed the purchase, not its
// payment — so every existing review gate (readiness, posting, linking, retries) keeps holding it.
export async function pendingSettlements(batch: any) {
  const result = new Map<number, any>()
  if (!isPending(batch)) return result
  const strong = new Map<number, any>(), exact = new Map<number, any>(), weak = new Map<number, any>()
  const rowView = (r: any) => ({ line: r.line, kind: r.kind, purchaseDate: r.purchaseDate, description: r.description, amount: r.amount, statementMonth: r.statementMonth || '', purchaseAmount: r.purchaseAmount, paymentAmount: r.paymentAmount, reviewReason: r.sourceReviewReason || '' })
  if (batch.finalization) {
    if (batch.finalization.sourceHash !== batch.hash || batch.finalization.period?.kind !== 'statement') fail(409, 'Finalized source evidence changed')
    for (const row of activeImportRows(batch)) exact.set(row.line, { state: 'finalized', source: { importId: String(batch._id), sourceHash: batch.hash, period: batch.finalization.period, lines: batch.rows.map((r: any) => r.line), match: 'finalization', row: rowView(row) } })
  }
  const related: any[] = await FinanceImport.find({ ownerId: batch.ownerId, accountId: batch.accountId, 'sourceReferences.groups.targets.importId': String(batch._id) }).limit(101).lean()
  if (related.length > 100) fail(409, 'Too many settlement sources; review the source history')
  for (const other of related) {
    const references = await importSourceReferences(other)
    for (const group of references) {
      const target = group.targets.find(t => t.importId === String(batch._id))
      if (!target) continue
      const rows = other.rows.filter((r: any) => group.lines.includes(r.line))
      if (group.state === 'source_overlap_review') {
        const bucket = group.match === 'pending_candidate' ? weak : strong
        const reason = group.match === 'pending_candidate' ? '同じカードに未照合の明細があります。利用先・日付・金額などを比較するまで、追加分を購入件数に加えません。' : '未請求明細と件数・金額などが一致しません。元の明細と比較してください。'
        const candidate = { importId: String(other._id), sourceHash: other.hash, period: other.finalization?.period || other.period, final: isFinalStatement(other), lines: group.lines }
        for (const line of target.lines) { const forecastRow = batch.rows.find((r: any) => r.line === line); const entry = bucket.get(line) || { state: 'review', reason, candidates: [] }; entry.candidates.push({ ...candidate, rows: rows.map((r: any) => ({ ...rowView(r), pairable: candidate.final && resolutionTargetEligible(forecastRow, r) })) }); bucket.set(line, entry) }
      } else if (isFinalStatement(other)) {
        for (const [index, line] of target.lines.entries()) {
          const row = rows[index] || rows[0], source = { importId: String(other._id), sourceHash: other.hash, period: other.finalization?.period || other.period, lines: group.lines, match: group.match || 'fingerprint', row: rowView(row) }
          // A billed pairing with a row the issuer kept under individual review names the source but stays in review: not finalized, not paid, not closed.
          exact.set(line, group.match === 'pending_resolution' && row.kind !== 'expense' ? { state: 'review', reason: row.sourceReviewReason || '確定明細の支払欄の個別確認が必要です。', source } : { state: 'finalized', source })
        }
      }
    }
  }
  let records: Map<number, any>
  try { records = forecastResolutions(batch) } catch { return fail(409, 'Forecast resolution records are invalid; review the source history') }
  for (const row of activeImportRows(batch)) {
    const record = records.get(row.line) || null
    const settlement = strong.get(row.line) || exact.get(row.line) || (record?.state === 'closed' ? { state: 'closed' } : null) || weak.get(row.line) || { state: 'pending' }
    // A line disputed by a strong group and held by candidate groups offers every statement candidate: the owner's pairing may be any of them.
    const view = settlement.state === 'review' ? { ...settlement, candidates: [...(strong.get(row.line)?.candidates || []), ...(weak.get(row.line)?.candidates || [])] } : settlement
    if (!record) { result.set(row.line, view); continue }
    const own = settlement.state === 'finalized' && record.state === 'billed' && settlement.source.match === 'pending_resolution' && settlement.source.importId === record.target.importId
    result.set(row.line, { ...view, resolution: { ...record, superseded: settlement.state === 'finalized' && !own } })
  }
  return result
}
// The calendar link of a statement batch (plan omf-calendar-gmail-build-20261015 §2 S15): runs after the batch is stored
// and again on every re-delivery while the earlier result is unfinished (pending, unbound, no due date, review, no
// authority). It never blocks the import: a failure here leaves the batch pending for the next delivery or binding.
async function linkImportCalendar(ownerId: string, account: any, batch: any, metadata: any) {
  let calendar: any
  try {
    const fresh: any = await FinancialAccount.findById(account._id).lean()
    calendar = await reconcileBill(ownerId, fresh || account, importEvidence(batch, metadata?.paymentDueDate), 'statement-csv')
  } catch (error: any) { calendar = { state: 'pending', retry: true, error: error?.name || 'Error', at: new Date() } }
  await FinanceImport.updateOne({ _id: batch._id }, { $set: { calendar } })
  return calendar
}
export async function acceptImport(ownerId: string, account: any, bytes: Buffer, metadata: any, collectorId?: string) {
  if (collectorId) metadata = await collectorImportMetadata(ownerId, account, bytes, metadata)
  let parsed: ReturnType<typeof parseCardImport>
  const aplusUpload = collectorId && account.provider === 'aplus'
  const invalidArtifact = aplusUpload ? 'aplus-invalid-artifact' : undefined
  try { parsed = parseFinanceImport(bytes, account, metadata) } catch (error: any) { fail(400, error.message, invalidArtifact) }
  if (metadata.pageCount !== undefined && (!Number.isSafeInteger(Number(metadata.pageCount)) || Number(metadata.pageCount) !== parsed!.rows.length)) fail(400, 'CSV row count does not match the card statement', invalidArtifact)
  const lookup = { ownerId, accountId: account._id, hash: parsed!.sha256 }
  const duplicate = async (batch: any) => {
    if (account.provider === 'aplus' && JSON.stringify(batch.period) !== JSON.stringify(parsed!.period)) fail(409, 'This file was already uploaded with different statement metadata; review the original import', aplusUpload ? 'aplus-period-conflict' : undefined)
    // Unfinished calendar work is re-run on re-delivery (the owner's re-upload with the due date, the collector's retry);
    // a historical batch without a calendar record is left alone.
    const calendar = batch.calendar?.state && RETRY_IMPORT_STATES.includes(batch.calendar.state) ? await linkImportCalendar(ownerId, account, batch, metadata) : batch.calendar
    return { id: String(batch._id), rowCount: batch.rowCount, duplicateFile: true, ...(calendar ? { calendar } : {}) }
  }
  const needsFinalization = (batch: any) => isPending(batch) && !parsed!.sourceStatus && parsed!.period.kind === 'statement'
  const existing: any = await FinanceImport.findOne(lookup).select('_id provider rowCount period sourceStatus finalization calendar reconciliation hash collectorId rows').lean()
  if (existing && !needsFinalization(existing)) return duplicate(existing)
  // Import creation and posting/draft writes share the same account lease.
  const lease = randomUUID()
  const locked = await FinancialAccount.findOneAndUpdate({ _id: account._id, ownerId, active: true, $or: [{ commitLeaseUntil: { $exists: false } }, { commitLeaseUntil: null }, { commitLeaseUntil: { $lte: new Date() } }] }, { $set: { commitLease: lease, commitLeaseUntil: new Date(Date.now() + 60000) } }, { new: true }).lean()
  if (!locked) fail(409, 'Another import or draft is being saved; retry shortly')
  try {
    // Validate against the live card membership after obtaining the lease.
    try { parsed = parseFinanceImport(bytes, locked, metadata) } catch (error: any) { fail(400, error.message) }
    const retry: any = await FinanceImport.findOne(lookup).lean()
    if (retry) {
      if (needsFinalization(retry)) {
        await importSourceReferences(retry)
        if (retry.finalization && JSON.stringify(retry.finalization.period) !== JSON.stringify(parsed!.period)) fail(409, 'This source already has a different finalized statement period')
        if (!await FinancialAccount.exists({ _id: account._id, ownerId, commitLease: lease, commitLeaseUntil: { $gt: new Date() } })) fail(409, 'Import lease expired; retry')
        if (!retry.finalization) await FinanceImport.updateOne({ _id: retry._id, ownerId }, { $set: { finalization: { sourceHash: retry.hash, period: parsed!.period, confirmedAt: new Date() } } })
        const calendar = importCalendarEligible(locked, parsed!) ? await linkImportCalendar(ownerId, locked, { ...retry, period: parsed!.period }, metadata) : undefined
        return { id: String(retry._id), rowCount: retry.rowCount, duplicateFile: true, finalized: true, ...(calendar ? { calendar } : {}) }
      }
      return duplicate(retry)
    }
    const calendarEligible = importCalendarEligible(locked, parsed!)
    const data = { _id: new mongoose.Types.ObjectId(), ownerId, accountId: account._id, hash: parsed!.sha256, provider: account.provider || 'amex', sourceStatus: parsed!.sourceStatus, sourceFormat: parsed!.sourceFormat, sourceCapturedAt: parsed!.sourceCapturedAt, reconciliation: parsed!.reconciliation, originalName: (account.provider || 'amex') + '-activity.' + (parsed!.sourceFormat || 'csv'), bytes: bytes.length, encoding: parsed!.encoding, parserVersion: parsed!.parserVersion, period: parsed!.period, rows: parsed!.rows, rowCount: parsed!.rows.length, downloadedAt: new Date(), collectorId, ...(calendarEligible ? { calendar: { state: 'pending', at: new Date() } } : {}) }
    // The lease serializes the complete scan with other account writers. Renew only a still-owned, live lease.
    let renewAt = Date.now() + 20000
    const sourceReferences = await buildPagedSourceReferences(data, async (phase, visit) => {
      const filter = { ownerId, accountId: account._id, ...(phase === 'resolutions' ? {sourceStatus:'pending', forecastResolutions:{$exists:true}} : {}) }
      const cursor = FinanceImport.find(filter).select(referenceFields).sort({_id:1}).lean().cursor({batchSize:historyBatchSize})
      try {
        for await (const prior of cursor) {
          if (Date.now() >= renewAt) {
            const renewed = await FinancialAccount.updateOne({ _id: account._id, ownerId, commitLease: lease, commitLeaseUntil: {$gt:new Date()} },
              { $set: {commitLeaseUntil:new Date(Date.now()+60000)} })
            if (!renewed.matchedCount) fail(409, 'Import lease expired; retry')
            renewAt = Date.now() + 20000
          }
          if (phase === 'history') await importSourceReferences(prior)
          visit(prior)
        }
      } finally { await cursor.close() }
    }).catch((error: any) => {
      if (error?.code === 'invalid-import-reference') fail(409, 'Overlapping purchase groups need source review before this file can be imported')
      throw error
    })
    await importSourceReferences({ ...data, sourceReferences })
    const target = archivePath(parsed!.sha256); await mkdir(path.dirname(target), { recursive: true })
    const temporary = target + '.' + randomUUID() + '.partial'
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 })
    try { await link(temporary, target) } catch (error: any) { if (error.code !== 'EEXIST') throw error; if (digest(await readFile(target)) !== parsed!.sha256) fail(500, 'Archived file integrity mismatch') }
    finally { await unlink(temporary) }
    if (!await FinancialAccount.exists({ _id: account._id, ownerId, commitLease: lease, commitLeaseUntil: { $gt: new Date() } })) fail(409, 'Import lease expired; retry')
    const batch = await FinanceImport.create({ ...data, sourceReferences })
    await FinancialAccount.updateOne({ _id: account._id, ownerId, commitLease: lease }, { $set: { lastSuccessAt: new Date(), lastMessage: parsed!.rows.length + ' rows downloaded' } })
    const calendar = calendarEligible ? await linkImportCalendar(ownerId, locked, batch, metadata) : undefined
    return { id: batch._id.toString(), rowCount: batch.rowCount, duplicateFile: false, ...(calendar ? { calendar } : {}) }
  } finally { await FinancialAccount.updateOne({ _id: account._id, ownerId, commitLease: lease }, { $unset: { commitLease: '', commitLeaseUntil: '' } }) }
}

async function candidates(account: any, rows: CardRow[], organizationId?: mongoose.Types.ObjectId) {
  const dates = [...new Set(rows.flatMap(row => [row.purchaseDate, row.processingDate]).filter((date): date is string => typeof date === 'string'))]
  const cards = account.cardIdentifiers.map((v: string) => v.slice(-4))
  const sorted = dates.sort()
  if (!sorted.length) return []
  const records: any[] = await Transaction.find({ ...(organizationId ? { organizationId } : {}), date: { $gte: new Date(Date.parse(sorted[0]) - 9*3600000), $lt: new Date(Date.parse(sorted.at(-1)!) + 86400000) }, amount: { $in: rows.map(r => Math.abs(r.amount)) }, 'metadata.financeEntryId': { $exists: false }, $or: [{ cardNumber: { $in: [...cards, ...account.cardIdentifiers] } }, { cardNumber: { $exists: false } }, { cardNumber: '' }, { cardNumber: null }] }).select('_id date amount notes productName cardNumber type').limit(10001).lean()
  if (records.length > 10000) fail(409, 'Too many historical matches; split the import period')
  return records
}
export async function reviewImport(ownerId: string, importId: string, organizationId?: mongoose.Types.ObjectId) {
  const batch = await ownedImport(ownerId, importId)
  const account = await ownedAccount(ownerId, batch.accountId.toString())
  const rows: CardRow[] = batch.rows
  const references = await importSourceReferences(batch)
  const settlements = await pendingSettlements(batch)
  const [entries, legacy] = await Promise.all([FinanceEntry.find({ accountId: account._id, $or: [{ fingerprint: { $in: rows.map(r => r.fingerprint) } }, { 'row.purchaseDate': { $in: rows.map(r => r.purchaseDate) }, 'row.amount': { $in: rows.map(r => r.amount) } }] }).limit(20001).lean(), candidates(account, rows, organizationId)])
  if (entries.length > 20000) fail(409, 'Too many source matches; split the import period')
  const byKey = new Map(entries.map((entry: any) => [entry.key, entry]))
  const view = rows.map(row => {
    const entry: any = byKey.get(row.key)
    const manual: any = byKey.get(`${row.key}:manual:${batch._id}:${row.line}`)
    const matches = legacy.filter(v => [new Date(v.date).toISOString().slice(0, 10), new Date(new Date(v.date).getTime()+9*3600000).toISOString().slice(0,10)].some(date => date === row.purchaseDate || date === row.processingDate) && v.amount === Math.abs(row.amount)).slice(0,10)
    let state = row.kind === 'expense' ? 'new' : row.kind
    if (entry) state = entry.importId.toString() === batch._id.toString() ? entry.state === 'posted' ? 'posted' : entry.linkedExisting ? 'legacy_review' : 'new' : entry.state !== 'posted' ? 'in_progress' : entry.coverage === batch.period.key ? 'duplicate' : 'overlap_review'
    else if (matches.length && row.kind === 'expense') state = 'legacy_review'
    else if (row.kind === 'expense' && entries.some((e: any) => e.fingerprint !== row.fingerprint && e.row.purchaseDate === row.purchaseDate && e.row.cardIdentifier === row.cardIdentifier && e.row.amount === row.amount && e.row.description.normalize('NFC') === row.description.normalize('NFC'))) state = 'correction_review'
    if (manual?.state === 'posted') state = 'posted'
    const sourceReference = references.find(g => g.lines.includes(row.line))
    if (sourceReference) state = sourceReference.state
    return { ...row, state, settlement: settlements.has(row.line) ? { ...settlements.get(row.line), ...(entry?.draftSnapshot?.postingDate ? { postingDate: entry.draftSnapshot.postingDate } : {}) } : null, ...(sourceReference ? { sourceReference } : {}), skipped: batch.decisions?.[String(row.line)] === 'skip', transactionId: manual?.transactionId || entry?.transactionId, existing: matches.map(v => ({ id: v._id.toString(), date: v.date, amount: v.amount, description: v.notes || v.productName || '', cardNumber: v.cardNumber || '' })) }
  })
  const { commitLease: _lease, commitLeaseUntil: _leaseUntil, ...visibleAccount } = account
  return { id: batch._id.toString(), account: visibleAccount, period: batch.period, sourceStatus: batch.sourceStatus, sourceFormat: batch.sourceFormat || 'csv', rowCount: batch.rowCount, downloadedAt: batch.downloadedAt, hash: batch.hash, mappingPreview: !!batch.mappingPreview, requiresDraft: isPending(batch) || account.provider === 'aplus' || !!batch.mappingPreview, reconciliation: batch.reconciliation, rows: view }
}

export async function reviewMapping(ownerId: string, importId: string) {
  const batch = await ownedImport(ownerId, importId)
  const account = await ownedAccount(ownerId, batch.accountId.toString())
  let rows: ReturnType<typeof mappingRows>
  const sourceReferences = await importSourceReferences(batch)
  const activeLines = new Set(activeImportRows(batch).map(r => r.line))
  try { rows = mappingRows(batch).filter(r => activeLines.has(r.line)) } catch { fail(409, 'Saved mapping does not match the original statement; review the source before continuing') }
  const { mappingPreparation } = await import('./financeDraftService')
  return { id: batch._id.toString(), account: { id: account._id.toString(), name: account.name }, period: batch.period, preparedAt: batch.mappingPreview?.preparedAt || null, sourceReferences, ...await mappingPreparation(ownerId, batch, account, rows!) }
}

export async function commitImport(ownerId: string, importId: string, body: any) {
  return commitScopedImport(ownerId, importId, body)
}

export async function commitCompanyImport(ownerId: string, importId: string, body: any, organizationId: mongoose.Types.ObjectId) {
  return commitScopedImport(ownerId, importId, body, organizationId)
}

// A saved provisional default must not silently override the bill's confirmed date.
// Preserve a deliberate accounting date, including explicitly keeping the saved date in the confirmation screen.
function postingSnapshot(snapshot: any, row: any, decision: any) {
  if (snapshot.postingDate || row.settlement?.source?.match !== 'pending_resolution') return snapshot
  const confirmed = row.settlement.source.row, draftDate = snapshot.transaction?.date
  const provisionalDate = row.processingDate || row.purchaseDate, source = snapshot.evidence?.date?.source
  const keepDraft = !!draftDate && (typeof decision.keepDraftDate === 'boolean' ? decision.keepDraftDate : draftDate !== provisionalDate || !!source && !['amex', 'aplus', 'default'].includes(source))
  const date = keepDraft ? draftDate : confirmed.purchaseDate
  return { ...snapshot, postingDate: { date, mode: keepDraft ? 'draft' : 'confirmed', draftDate, provisionalDate, confirmedDate: confirmed.purchaseDate } }
}

async function commitScopedImport(ownerId: string, importId: string, body: any, organizationId?: mongoose.Types.ObjectId) {
  if (!Array.isArray(body?.decisions) || !body.decisions.length || body.decisions.length > 5000) fail(400, 'Select rows to review')
  const initial = await ownedImport(ownerId, importId)
  // External client/category labels are preview data, not ledger ObjectIds.
  if ((isPending(initial) || initial.mappingPreview || initial.provider === 'aplus') && body.decisions.some((decision: any) => decision?.action === 'import' && !Number.isSafeInteger(decision.draftRevision))) fail(409, 'This statement has a classification preview; ledger posting requires the client and category mappings to be finalized')
  const lease = randomUUID(), now = new Date()
  const locked = await FinancialAccount.findOneAndUpdate({ _id: initial.accountId, ownerId, $or: [{ commitLeaseUntil: { $exists: false } }, { commitLeaseUntil: null }, { commitLeaseUntil: { $lte: now } }] }, { $set: { commitLease: lease, commitLeaseUntil: new Date(Date.now() + 60000) } }, { new: true })
  if (!locked) fail(409, 'Another import is being reviewed; retry shortly')
  let posted = 0, linked = 0, skipped = 0
  try {
    await verifyPostingCompany(ownerId, initial, organizationId)
    const view = await reviewImport(ownerId, importId, organizationId)
    const rows = new Map(view.rows.map(r => [r.line, r]))
    const seen = new Set<number>()
    const snapshots = new Map<number, any>()
    if (body.accountCategoryId && !await AccountCategory.exists({ _id: id(body.accountCategoryId) })) fail(400, 'Unknown accounting category')
    // Validate the complete request before recording any decision. Writes remain resumable after an interruption.
    for (const decision of body.decisions) {
      const row = rows.get(decision?.line)
      if (!row || seen.has(decision.line) || !['import','skip','link'].includes(decision.action)) fail(400, 'Invalid review decision')
      seen.add(decision.line)
      if (decision.action !== 'skip') assertEditableImportRow(initial, row.line)
      if (['posted','duplicate'].includes(row.state) || decision.action === 'skip') continue
      if (row.settlement && row.settlement.state !== 'finalized') fail(409, '未請求明細は購入件数に含まれます。帳簿への登録は確定明細との照合後に行ってください。')
      if (row.state === 'in_progress') fail(409, 'An earlier import must finish before this row can be reviewed')
      if (row.kind !== 'expense' || !row.purchaseDate || !row.cardIdentifier) fail(400, 'Statement exceptions are retained for review; only dated spending with an identified card can be posted here')
      if (['legacy_review','overlap_review','correction_review'].includes(row.state) && decision.confirmNew !== true && decision.action !== 'link') fail(409, 'Resolve the possible duplicate before posting')
      if (decision.action === 'link' && (row.state !== 'legacy_review' || !row.existing.some(v => v.id === decision.transactionId))) fail(400, 'Choose an exact historical candidate')
      if (decision.action === 'import') {
        const reserved: any = await FinanceEntry.findOne({ ownerId, importId: initial._id, line: row.line }).lean()
        if (reserved?.draftSnapshot) {
          if (reserved.draftSnapshot.revision !== decision.draftRevision) fail(409, 'Resume the previously approved draft revision')
          snapshots.set(row.line, postingSnapshot(reserved.draftSnapshot, row, decision))
        } else if (decision.draftRevision !== undefined) {
          const { draftSnapshot } = await import('./financeDraftService')
          snapshots.set(row.line, postingSnapshot(await draftSnapshot(ownerId, initial, row, decision.draftRevision), row, decision))
        } else if (locked.provider === 'aplus' || locked.accounting || await FinanceDraft.exists({ ownerId, importId: initial._id, line: row.line })) fail(409, 'Review and approve the saved draft before posting')
      }
    }
    if (organizationId && body.decisions.some((decision: any) => decision.action !== 'skip' && !['posted', 'duplicate'].includes(rows.get(decision.line)!.state))) await claimPostingCompany(ownerId, initial, organizationId)
    for (const decision of body.decisions) {
      const row = rows.get(decision.line)!
      if (decision.action !== 'skip') assertEditableImportRow(initial, row.line)
      if (row.state === 'posted' || row.state === 'duplicate') { skipped++; continue }
      if (decision.action === 'skip') { await FinanceImport.updateOne({ _id: initial._id, ownerId }, { $set: { [`decisions.${row.line}`]: 'skip' } }); skipped++; continue }
      if (row.kind !== 'expense' || !row.purchaseDate || !row.cardIdentifier) fail(400, 'Statement exceptions are retained for review; only dated spending with an identified card can be posted here')
      if (['legacy_review','overlap_review','correction_review'].includes(row.state) && decision.confirmNew !== true && decision.action !== 'link') fail(409, 'Resolve the possible duplicate before posting')
      const renewed = await FinancialAccount.updateOne({ _id: initial.accountId, commitLease: lease, commitLeaseUntil: { $gt: new Date() } }, { $set: { commitLeaseUntil: new Date(Date.now() + 60000) } })
      if (!renewed.matchedCount) fail(409, 'Import lease expired; retry')
      const key = row.state === 'overlap_review' && decision.action === 'import' ? `${row.key}:manual:${initial._id}:${row.line}` : row.key
      let transactionId = new mongoose.Types.ObjectId()
      if (decision.action === 'link') {
        const selected = row.existing.find(v => v.id === decision.transactionId)
        if (!selected || row.state !== 'legacy_review') fail(400, 'Choose an exact historical candidate')
        transactionId = new mongoose.Types.ObjectId(id(decision.transactionId))
      }
      const entry: any = await FinanceEntry.findOneAndUpdate({ accountId: initial.accountId, key }, { $setOnInsert: { ownerId, fingerprint: row.fingerprint, occurrence: row.occurrence, coverage: initial.period.key, importId: initial._id, line: row.line, transactionId, row, ...(organizationId ? { postingOrganizationId: organizationId } : {}), draftSnapshot: snapshots.get(row.line), linkedExisting: decision.action === 'link', state: 'reserved' } }, { upsert: true, new: true })
      if (entry.importId.toString() !== initial._id.toString()) fail(409, 'Source row was claimed by another import; refresh the review')
      if (organizationId ? String(entry.postingOrganizationId) !== String(organizationId) : !!entry.postingOrganizationId) fail(409, 'Posting company or reservation ownership needs review')
      if (entry.state === 'posted') { skipped++; continue }
      if (entry.linkedExisting !== (decision.action === 'link') || (entry.linkedExisting && entry.transactionId.toString() !== decision.transactionId)) fail(409, 'Resume the previously selected action for this row')
      // Older interrupted reservations have no date choice yet. Capture it before any ledger effect, then reuse it on retries.
      const postingDate = snapshots.get(row.line)?.postingDate
      if (postingDate && entry.draftSnapshot && !entry.draftSnapshot.postingDate) {
        await FinanceEntry.updateOne({ _id: entry._id, 'draftSnapshot.postingDate': { $exists: false } }, { $set: { 'draftSnapshot.postingDate': postingDate } })
        entry.draftSnapshot.postingDate = postingDate
      }
      if (entry.linkedExisting) {
        // A link records evidence without rewriting the user's existing accounting data.
        if (!await Transaction.exists({ _id: entry.transactionId, ...(organizationId ? { organizationId } : {}) })) fail(409, 'Historical transaction no longer exists')
        linked++
      } else {
        // The confirmed statement row of a finalized forecast (plan omf-aplus-reconciliation-resolution-20261104 R2, READBACK B2): the
        // billed date and amount for a resolved forecast, identical to the row's own values for an exact match.
        const confirmed = row.settlement?.source?.row
        const payload = {
          referenceNumber: `${(view.account.provider || 'amex').toUpperCase()}-${entry._id}`, status: 'completed',
          accountCategoryId: body.accountCategoryId || undefined,
          hasReceipt: false, notes: row.description, items: [], attachments: [], tags: ['imported', view.account.provider || 'amex'],
          ...(entry.draftSnapshot?.transaction || {}),
          date: new Date(entry.draftSnapshot?.postingDate?.date || entry.draftSnapshot?.transaction?.date || confirmed?.purchaseDate || row.purchaseDate),
          // CSV amount, card and transaction type cannot be overridden by a draft.
          amount: confirmed?.amount ?? row.amount, type: '支出', paymentMethod: 'クレジットカード', cardNumber: row.cardIdentifier.slice(-4),
          metadata: { ...(row.settlement?.source ? { finalizedSource: row.settlement.source } : {}), financeEntryId: entry._id.toString(), financialAccountId: initial.accountId.toString(), importBatchId: initial._id.toString(), importSource: view.account.provider || 'amex', originalCardIdentifier: row.cardIdentifier, processingDate: row.processingDate, currency: row.currency, foreignAmount: row.foreignAmount, exchangeRate: row.exchangeRate, ...(entry.draftSnapshot ? { financeDraftId: entry.draftSnapshot.draftId, financeDraftRevision: entry.draftSnapshot.revision, mappingPurpose: entry.draftSnapshot.purpose, mappingEvidence: entry.draftSnapshot.evidence, financeDocuments: entry.draftSnapshot.documents } : {}) },
          timeline: [{ type: 'imported', title: view.account.provider === 'aplus' ? 'Aplus取込' : 'Amex取込', timestamp: new Date(), description: `${view.account.name} / ${initial.period.start} - ${initial.period.end}` }]
        }
        if (organizationId) await insertCompanyPosting(entry, payload, organizationId)
        else await Transaction.updateOne({ _id: entry.transactionId }, { $setOnInsert: payload }, { upsert: true, runValidators: true })
        posted++
      }
      await FinanceEntry.updateOne({ _id: entry._id }, { $set: { state: 'posted' } })
      await FinanceImport.updateOne({ _id: initial._id }, { $unset: { [`decisions.${row.line}`]: '' } })
    }
    return { posted, linked, skipped }
  } finally { await FinancialAccount.updateOne({ _id: initial.accountId, commitLease: lease }, { $unset: { commitLease: '', commitLeaseUntil: '' } }) }
}

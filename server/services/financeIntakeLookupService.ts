import { randomUUID } from 'node:crypto'
import { createError } from 'h3'
import { IntakeLookup, IntakeLookupAccount, IntakeLookupEvidence, initializeIntakeLookups } from '../models/FinanceIntakeLookup'
import { digest } from '../../shared/amex.mjs'
import { emptyValues } from '../../shared/finance-draft.mjs'
import { validateReport, validateSources } from '../../shared/finance-research.mjs'
import { capturedTaxPage, retryableWorkerFailure, sortLookupResult, taxPageAddress } from '../../shared/finance-intake-sellers.mjs'

const LEASE_MS = 10 * 60 * 1000
const publicResearch = 'まずサイトの特定商取引法に基づく表記や会社概要を開いてください。会社名や番号が分からなければ店舗名・サイト名・会社名でウェブ検索し、見つけたページをページリーダーで開いてください。会社名と登録番号（Tと13桁）は取得した公開ページの原文だけを引用し、supplier に入れてください。番号があれば https://www.invoice-kohyo.nta.go.jp/regno-search/detail?selRegNo=<13桁の数字> をページリーダーで開いてください。'
const findingInstruction = '種別の根拠となる記載を引用し、findings は companyInfo の1件だけ、basis は reasoned、valueJson は種別の文字列をJSONにしたものにしてください。'
const instructions = {
  website: 'このサイトの運営会社と登録番号を調べてください。種別は自社販売、出店者が販売、個人が出品、出店者と個人のいずれかで、そのサイト自身のページから引用してください。',
  seller: 'この商品ページの販売者自身の会社と登録番号を調べてください。サイト運営会社が販売者だとページに書かれている場合だけ、その会社を答えてください。種別は事業者、個人、特定できないのいずれかです。'
}
type LookupType = keyof typeof instructions
type LookupInput = {
  ownerId: string, type: LookupType, host: string, identity: string,
  newestOrderAt: Date, orderCreatedAt?: Date, merchantUrl: string, merchant: string
}
const expired = () => createError({ statusCode: 409, statusMessage: 'Lookup lease expired' })
const release = { lease: '', leaseUntil: '', agentId: '' }

export function intakeLookupKey(ownerId: string, type: LookupType | 'number', host: string, identity = '') {
  return digest(JSON.stringify([String(ownerId), type, host, identity]))
}

// Re-reading an order leaves its lookup alone. A later order changes only the input
// for the next claim. An already claimed job continues with its original snapshot.
export async function queueIntakeLookup(input: LookupInput) {
  await initializeIntakeLookups()
  const { ownerId, type, host, identity, newestOrderAt, orderCreatedAt = newestOrderAt, merchantUrl, merchant } = input
  const key = intakeLookupKey(ownerId, type, host, identity)
  const created = new Date()
  let row: any
  try {
    row = await IntakeLookup.findOneAndUpdate({ key }, { $setOnInsert: {
      ownerId, type, host, identity, newestOrderAt, merchantUrl, merchant,
      state: 'queued', queuedAt: created, events: [{ at: created, stage: 'queued' }], createdAt: created, updatedAt: created
    } }, { new: true, upsert: true, timestamps: false }).select('_id newestOrderAt').lean()
  } catch (error: any) {
    if (error.code !== 11000) throw error
    row = await IntakeLookup.findOne({ key }).select('_id newestOrderAt').lean()
    if (!row) throw error
  }
  if (row.newestOrderAt < orderCreatedAt) {
    const newer = { _id: row._id, newestOrderAt: { $lt: orderCreatedAt } }
    const next: Record<string, any> = { newestOrderAt, merchantUrl: { $literal: merchantUrl }, merchant: { $literal: merchant } }
    if (type === 'seller' && identity.startsWith('seller-id:')) {
      // Test state and advance the newest address in the same write. An overlap scan
      // can never requeue the same failed seller for the same order a second time.
      for (const [field, value] of Object.entries({ state: 'queued', attempts: 0, repeat: true, queuedAt: created,
        retryStopped: false, workerFailedAt: null, revision: { $add: ['$revision', 1] } })) {
        next[field] = { $cond: [{ $eq: ['$state', 'failed'] }, value, '$' + field] }
      }
    }
    await IntakeLookup.updateOne(newer, [{ $set: next }], { updatePipeline: true })
  }
  return String(row._id)
}

function jobFor(row: any, day: string) {
  const website = row.type === 'website'
  const merchantUrl = row.taxJobNumber ? taxPageAddress(row.taxJobNumber) : website ? 'https://' + row.host + '/' : row.merchantUrl
  const merchant = row.taxJobNumber || website ? '' : row.merchant
  const source = { kind: 'intake', purchaseDate: day, merchant, merchantUrl, description: '',
    orderId: '', externalOrderId: '', amount: '', currency: '', service: '', account: '' }
  const values = emptyValues({ purchaseDate: day, description: '' })
  const context = { kind: 'intake', merchantUrl, merchant, source, values, references: {}, documents: [], lessons: [] }
  const instruction = row.taxJobNumber
    ? '指定された国税庁公表サイトのページだけをページリーダーで開いてください。他のページを開いたり、検索したりしないでください。会社情報は返さず、supplier は null、findings は空の配列にしてください。'
    : instructions[row.type as LookupType] + publicResearch + findingInstruction
  const text = JSON.stringify({ source, values, instruction })
  const firstSource = { id: 's0', kind: 'context', title: '公開ページの調査依頼', url: '', text,
    hash: digest(text), capturedAt: new Date().toISOString() }
  return { context, instruction, firstSource }
}

// A delivered report remains evidence that the worker ran, even if that other
// row is queued or fails later. A subsequent outage ends only this row's retries.
async function workerFailureFields(row: any, at: Date) {
  const previous = row.workerFailedAt || (retryableWorkerFailure(row.failure) && row.finishedAt)
  const delivered = previous && await IntakeLookup.exists({ _id: { $ne: row._id }, lastDeliveredAt: { $gt: previous, $lte: at } })
  return { workerFailedAt: at, retryStopped: !!delivered }
}

export function ordinaryLookupState(row: any) {
  if (row.taxResumeLookup) return { state: 'queued', failure: '' }
  if (row.shown?.state === 'failed') return { state: 'failed', failure: row.shown.failure }
  return { state: 'ready', failure: '' }
}

export async function claimIntakeLookup(agent: any) {
  await initializeIntakeLookups()
  const operator = await IntakeLookupAccount.exists({ key: 'worker', ownerId: agent.ownerId })
  if (!operator || agent.researchEnabled !== true) return { job: null }
  const listed = await IntakeLookupAccount.distinct('ownerId', { key: /^account:/ })
  const scope = { ownerId: { $in: listed } }
  const now = new Date()
  const expiredFilter = { ...scope, state: 'working', leaseUntil: { $lte: now }, attempts: { $gte: 2 } }
  const lost = await IntakeLookup.find(expiredFilter).select('lease failure workerFailedAt finishedAt taxJobNumber taxResumeLookup shown.state shown.failure').lean()
  for (const row of lost) {
    if (row.taxJobNumber) {
      await IntakeLookup.updateOne({ ...expiredFilter, _id: row._id, lease: row.lease },
        { $set: { ...ordinaryLookupState(row), attempts: 0, taxPage: { state: 'unread', number: row.taxJobNumber },
          ...(row.taxResumeLookup || row.shown?.state === 'failed' ? {} : { finishedAt: now }) }, $unset: { ...release, taxJobNumber: '', taxResumeLookup: '' }, $inc: { revision: 1 } })
      continue
    }
    const retry = await workerFailureFields(row, now)
    await IntakeLookup.updateOne({ ...expiredFilter, _id: row._id, lease: row.lease },
      { $set: { state: 'failed', failure: 'worker_lost', shown: { state: 'failed', failure: 'worker_lost' }, kind: '', finishedAt: now, ...retry }, $unset: release,
      $inc: { revision: 1 }, $push: { events: { at: now, stage: 'expired' } } })
  }
  const lease = randomUUID()
  const row: any = await IntakeLookup.findOneAndUpdate({ ...scope, $or: [
    { state: 'queued' }, { state: 'working', leaseUntil: { $lte: now }, attempts: { $lt: 2 } }
  ] }, { $set: { state: 'working', agentId: agent._id, lease, leaseUntil: new Date(+now + LEASE_MS) },
    $inc: { attempts: 1, revision: 1 } }, {
    new: true, sort: { repeat: 1, type: -1, newestOrderAt: -1, _id: 1 }
  }).lean()
  if (!row) return { job: null }
  const data = jobFor(row, new Date(+now + 9 * 3600000).toISOString().slice(0, 10))
  const saved = await IntakeLookup.updateOne({ _id: row._id, state: 'working', lease }, { $set: data })
  if (!saved.matchedCount) throw expired()
  return { job: { id: String(row._id), mode: 'intake', lease, instruction: data.instruction, context: data.context, sources: [data.firstSource] } }
}

function leaseFilter(agent: any, id: string, lease: string) {
  return { _id: id, agentId: agent._id, state: 'working', lease, leaseUntil: { $gt: new Date() } }
}

export async function holdsIntakeLookup(agent: any, id: string, lease: unknown) {
  if (agent.researchEnabled !== true || typeof lease !== 'string' || !/^[a-f\d]{24}$/i.test(id)) return false
  return !!await IntakeLookup.exists(leaseFilter(agent, id, lease))
}

export async function intakeLookupProgress(agent: any, id: string, body: any) {
  if (!['researching', 'web', 'mail', 'document', 'registry', 'checking'].includes(body.stage)) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid research stage' })
  }
  const update = await IntakeLookup.updateOne(leaseFilter(agent, id, body.lease),
    { $push: { events: { $each: [{ at: new Date(), stage: body.stage }], $slice: -30 } } })
  if (!update.matchedCount) throw expired()
  return { success: true }
}

function checkedResult(row: any, body: any) {
  const all = validateSources(body.sources)
  const first = all[0]
  if (first?.id !== 's0' || first.kind !== 'context' || first.text !== row.firstSource.text || first.hash !== row.firstSource.hash ||
      all.some((s: any) => digest(s.text) !== s.hash || Date.parse(s.capturedAt) > Date.now()) ||
      all.reduce((n: number, s: any) => n + s.text.length, 0) > 400000) throw Error('Invalid captured evidence')
  // The worker marks a PDF it read from a public address. validateSources drops the mark, so read it from the body.
  const marked = new Set(body.sources.filter((s: any) => s?.publicPage === true).map((s: any) => s.id))
  const isPublic = (s: any) => s.kind === 'web' || (s.kind === 'document' && marked.has(s.id) && s.url.startsWith('https://'))
  const sources = [row.firstSource, ...all.filter(isPublic)]
  const privateIds = new Set(all.filter((s: any) => s.id !== 's0' && !isPublic(s)).map((s: any) => s.id))
  const findings = Array.isArray(body.report?.findings) ? body.report.findings : []
  const citedPrivate = [body.report?.supplier, ...findings].some(part =>
    Array.isArray(part?.citations) && part.citations.some((c: any) => privateIds.has(c?.sourceId)))
  if (citedPrivate) throw Error('non_public_source')
  const report = validateReport(body.report, row.context, sources)
  const ownHost = new URL(row.context.merchantUrl).hostname
  const ownPage = sources.some((s: any) => s.kind === 'web' && s.url && new URL(s.url).hostname === ownHost)
  return { report, sources, failure: !report.supplier && !ownPage ? 'page_unreadable' : '' }
}

// Write the inactive slot before publishing its pointer. An expired claim cannot replace
// newer evidence. Concurrent copies of an identical POST can share the same slot.
async function saveEvidence(row: any, sources: any[], report: any) {
  const slot = row.evidenceSlot === 0 ? 1 : 0
  const contentHash = digest(JSON.stringify([report, sources]))
  try {
    await IntakeLookupEvidence.updateOne({ lookupId: row._id, slot, $or: [
      { revision: { $lt: row.revision } }, { revision: row.revision, digest: contentHash }
    ] }, { $set: { sources, revision: row.revision, digest: contentHash } }, { upsert: true })
  } catch (error: any) {
    if (error.code === 11000) throw expired()
    throw error
  }
  return slot
}

export async function finishIntakeLookup(agent: any, id: string, body: any) {
  const filter = () => leaseFilter(agent, id, body.lease)
  const row: any = await IntakeLookup.findOne(filter()).lean()
  if (!row) throw expired()
  let failure = '', refused = false
  let result: ReturnType<typeof checkedResult> | undefined
  if (body.failed === true) {
    failure = typeof body.diagnostic?.code === 'string' && body.diagnostic.code ? body.diagnostic.code : 'research_failed'
  } else {
    try { result = checkedResult(row, body); failure = result.failure }
    catch (error: any) { refused = true; failure = error.message === 'non_public_source' ? error.message : 'result_refused' }
  }
  const finishedAt = new Date()
  const fields: Record<string, any> = { state: failure ? 'failed' : 'ready', failure, finishedAt }
  if (!row.taxJobNumber) fields.report = result?.report ?? null
  if (!row.taxJobNumber && retryableWorkerFailure(failure)) Object.assign(fields, await workerFailureFields(row, fields.finishedAt))
  else if (!row.taxJobNumber) Object.assign(fields, { workerFailedAt: null, retryStopped: false })
  if (row.taxJobNumber) {
    // A follow-up supplies the registration only. Preserve the published identity and kind,
    // even when the worker returns no page or sends a failed post.
    const page = result && capturedTaxPage(row.taxJobNumber, result.sources)
    fields.taxPage = page || { state: 'unread', number: row.taxJobNumber }
    Object.assign(fields, ordinaryLookupState(row))
    if (row.taxResumeLookup) fields.attempts = 0
    if (row.taxResumeLookup || fields.state === 'failed') delete fields.finishedAt
  } else if (failure) {
    fields.shown = { state: 'failed', failure }
    fields.kind = ''
  } else if (result) {
    const website: any = row.type === 'seller' ? await IntakeLookup.findOne({
      key: intakeLookupKey(row.ownerId, 'website', row.host)
    }).select('shown correction').lean() : null
    Object.assign(fields, sortLookupResult({ type: row.type, host: row.host, report: result.report, sources: result.sources,
      day: row.context.source.purchaseDate, website: website?.correction?.company ? website.correction : website?.shown }))
    // Step three of the pass reads the published evidence revision. Keep an earlier
    // copy available for its own number while the new capture is waiting to be read.
    fields.taxScanPending = !!fields.shown.number
    fields.taxRequested = ''
  }
  if (result) {
    if (!row.taxJobNumber) {
      fields.evidenceSlot = await saveEvidence(row, result.sources, result.report)
      fields.evidenceRevision = row.revision
    }
    fields.lastDeliveredAt = finishedAt
  }
  const update = await IntakeLookup.updateOne(filter(), { $set: fields, $unset: { ...release, taxJobNumber: '', taxResumeLookup: '' }, $inc: { revision: 1 } })
  if (!update.matchedCount) throw expired()
  // The row already holds the answer. A failed store write costs other accounts one search at most.
  // The store is loaded here, so this module still loads where only the lookup rows are used.
  try { await (await import('./financeKnownNumberService')).saveLookupNumber(row, fields) }
  catch (error: any) { console.error('[Finance] known number store write failed', error?.name || 'Error') }
  if (refused) throw createError({ statusCode: 400, statusMessage: 'Lookup evidence refused' })
  return { success: true }
}

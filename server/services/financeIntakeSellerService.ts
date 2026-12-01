import { ensureConnection } from '../config/database'
import { IntakeRecord, initializeIntake } from '../models/FinanceIntake'
import { IntakeLookup, IntakeLookupAccount, IntakeLookupEvidence, IntakeLookupRequest, initializeIntakeLookups } from '../models/FinanceIntakeLookup'
import { FinanceChatAgent } from '../models/FinanceChat'
import User from '../models/User'
import { createError } from 'h3'
import { intakeLookupKey, queueIntakeLookup } from './financeIntakeLookupService'
import { orderAddresses, sellerBlock, websiteBlock, websiteHost, workerFailures } from '../../shared/finance-intake-sellers.mjs'

const batchSize = 500
const overlapMs = 10 * 60 * 1000
const orderProjection = {
  updatedAt: 1, 'values.merchant': 1, 'values.merchantUrl': 1,
  'extra.ファイルの種類': 1, 'extra.出品者区分': 1, 'extra.商品URL（全件）': 1
} as const

async function scanAccount(account: any, started: Date) {
  const ownerId = String(account.ownerId)
  const catchingUp = !account.markAt || !!account.cursorId
  const filter: Record<string, any> = { ownerId, updatedAt: { $lte: started } }
  if (account.cursorId) {
    filter.$or = [{ updatedAt: { $gt: account.markAt } }, { updatedAt: account.markAt, _id: { $gt: account.cursorId } }]
  } else if (account.markAt) {
    filter.updatedAt.$gte = new Date(+account.markAt - overlapMs)
  }
  const query = IntakeRecord.find(filter, orderProjection).hint({ ownerId: 1, updatedAt: 1 }).sort({ updatedAt: 1, _id: 1 })
  if (catchingUp) query.limit(batchSize)
  const orders: any[] = await query.lean()
  const hosts = new Map<string, { first: number, newest: Date }>()
  orders.forEach((record, index) => {
    for (const address of [record.values?.merchantUrl, ...orderAddresses(record)]) {
      const host = websiteHost(address)
      if (host) hosts.set(host, { first: hosts.get(host)?.first ?? index, newest: record.updatedAt })
    }
  })
  let firstFailure = orders.length
  if (hosts.size) {
    const keys = [...hosts.keys()].map(host => intakeLookupKey(ownerId, 'website', host))
    const existing = await IntakeLookup.find({ ownerId, key: { $in: keys } }).select('host newestOrderAt').lean()
    const seen = new Map(existing.map(row => [row.host, +row.newestOrderAt]))
    for (const [host, { first, newest }] of hosts) {
      if ((seen.get(host) ?? -Infinity) >= +newest) continue
      try {
        await queueIntakeLookup({ ownerId, type: 'website', host, identity: '', newestOrderAt: newest,
          merchant: '', merchantUrl: 'https://' + host + '/' })
      } catch (error: any) {
        firstFailure = Math.min(firstFailure, first)
        console.error('[Finance] intake website row failed', error?.name || 'Error')
      }
    }
  }
  // Advance only the checkpoint we read. Another pass or a removed membership
  // cannot have its progress overwritten by this one.
  const checkpoint = { _id: account._id, markAt: account.markAt ?? null, cursorId: account.cursorId ?? null }
  if (catchingUp && (firstFailure < orders.length || orders.length === batchSize)) {
    const last = orders[firstFailure - 1]
    if (last) await IntakeLookupAccount.updateOne(checkpoint, { $set: { markAt: last.updatedAt, cursorId: last._id } })
  } else {
    const markAt = orders[firstFailure]?.updatedAt || started
    await IntakeLookupAccount.updateOne(checkpoint, { $set: { markAt }, $unset: { cursorId: '' } })
  }
}

let lastPassAt: Date | null = null
export const intakeSellerLastPass = () => lastPassAt

const startOfJstDay = (date: Date) => new Date(Math.floor((+date + 9 * 3600000) / 86400000) * 86400000 - 9 * 3600000)

async function retryWorkerFailures(ownerIds: any[], now: Date) {
  await IntakeLookup.updateMany({
    ownerId: { $in: ownerIds }, state: 'failed', failure: { $in: workerFailures },
    retryStopped: { $ne: true }, finishedAt: { $lt: startOfJstDay(now) }
  }, { $set: { state: 'queued', repeat: true, attempts: 0, queuedAt: now }, $inc: { revision: 1 } })
}

export async function runIntakeSellerPass() {
  await ensureConnection()
  await initializeIntakeLookups()
  const started = new Date()
  const accounts = await IntakeLookupAccount.find({ key: /^account:/ }).select('ownerId markAt cursorId').lean()
  if (accounts.length) {
    await initializeIntake()
    for (const account of accounts) {
      try { await scanAccount(account, started) }
      catch (error: any) { console.error('[Finance] intake order scan failed', error?.name || 'Error') }
    }
    try { await retryWorkerFailures(accounts.map(account => account.ownerId), started) }
    catch (error: any) { console.error('[Finance] intake worker retries failed', error?.name || 'Error') }
  }
  lastPassAt = started
}

export async function orderSellerBlocks(ownerId: string, records: any[]) {
  if (!await IntakeLookupAccount.exists({ key: 'account:' + ownerId, ownerId })) return null
  const hosts = new Set<string>()
  for (const record of records) {
    for (const address of [record.values?.merchantUrl, ...orderAddresses(record)]) {
      const host = websiteHost(address)
      if (host) hosts.add(host)
    }
  }
  const keys = [...hosts].map(host => intakeLookupKey(ownerId, 'website', host))
  const rows = keys.length ? await IntakeLookup.find({ ownerId, key: { $in: keys } })
    .select('host state kind failure shown correction retryStopped').lean() : []
  const websites = new Map(rows.map(row => [row.host, row]))
  return records.map(record => {
    const address = record.values?.merchantUrl || ''
    const website = websiteBlock(address, websites.get(websiteHost(address)))
    const sellers = orderAddresses(record).map(link => sellerBlock(record, link, websites.get(websiteHost(link))))
    return { website, sellers }
  })
}

const validId = (value: unknown): value is string => typeof value === 'string' && /^[a-f\d]{24}$/i.test(value)
const missingLookup = () => createError({ statusCode: 404, statusMessage: 'Listed account or lookup not found' })

function listedScope(ownerId: unknown, ids: string[]) {
  if (ownerId === undefined) return { ownerId: { $in: ids } }
  if (!validId(ownerId) || !ids.includes(ownerId)) throw missingLookup()
  return { ownerId }
}

export async function recordSiteRequest(actorId: string, method: string, path: string, ownerId: unknown, reason: unknown) {
  await ensureConnection()
  await IntakeLookupRequest.create({ actorId, method, path, at: new Date(),
    ownerId: validId(ownerId) ? ownerId : undefined, reason: typeof reason === 'string' ? reason : undefined })
}

async function accountStats(account: any, today: Date) {
  const ownerId = account.ownerId
  const throughMark = account.cursorId
    ? { $or: [{ updatedAt: { $lt: account.markAt } }, { updatedAt: account.markAt, _id: { $lte: account.cursorId } }] }
    : { updatedAt: { $lte: account.markAt } }
  const [processed, counts, user] = await Promise.all([
    account.markAt ? IntakeRecord.countDocuments({ ownerId, ...throughMark }) : 0,
    IntakeLookup.aggregate([
      { $match: { ownerId } },
      { $group: { _id: { state: '$state', failure: '$failure' }, count: { $sum: 1 },
        endedToday: { $sum: { $cond: [{ $gte: ['$finishedAt', today] }, 1, 0] } },
        oldest: { $min: { $ifNull: ['$queuedAt', '$createdAt'] } },
        numbersWaiting: { $sum: { $cond: [{ $ne: [{ $ifNull: ['$shown.number', ''] }, ''] }, 1, 0] } } } }
    ]),
    User.findById(ownerId).select('name email').lean()
  ])
  let waiting = 0, oldestWaitingAt: Date | null = null, endedToday = 0, numbersWaiting = 0
  const failed = []
  for (const group of counts) {
    endedToday += group.endedToday
    numbersWaiting += group.numbersWaiting
    if (group._id.state === 'queued') {
      waiting += group.count
      if (!oldestWaitingAt || group.oldest < oldestWaitingAt) oldestWaitingAt = group.oldest
    }
    if (group._id.state === 'failed') failed.push({ reason: group._id.failure, count: group.count })
  }
  return { id: String(ownerId), name: user?.name || user?.email || String(ownerId), processed,
    waiting, oldestWaitingAt, endedToday, failed, numbersWaiting }
}

export async function developerSites(query: Record<string, unknown>) {
  const memberships = await IntakeLookupAccount.find({ key: /^account:/ }).sort({ key: 1 }).lean()
  const scope = listedScope(query.ownerId, memberships.map(m => String(m.ownerId)))
  if (query.lookupId !== undefined) {
    if (!validId(query.lookupId)) throw missingLookup()
    const row: any = await IntakeLookup.findOne({ ...scope, _id: query.lookupId })
      .select('report evidenceRevision evidenceSlot shown correction').lean()
    if (!row) throw missingLookup()
    const evidence = typeof row.evidenceRevision === 'number' ? await IntakeLookupEvidence.findOne({
      lookupId: row._id, slot: row.evidenceSlot, revision: row.evidenceRevision
    }).select('sources').lean() : null
    return { detail: { id: String(row._id), report: row.report, shown: row.shown,
      correction: row.correction, sources: evidence?.sources || [] } }
  }
  const pageSize = 20, page = Number(query.page ?? 1)
  if (!Number.isSafeInteger(page) || page < 1) throw createError({ statusCode: 400, statusMessage: 'Invalid page number' })
  const operator = await IntakeLookupAccount.findOne({ key: 'worker' }).select('ownerId').lean()
  const now = new Date()
  const [agent, accounts, rows, total] = await Promise.all([
    operator && FinanceChatAgent.findOne({ ownerId: operator.ownerId, researchEnabled: true, enabled: true, revokedAt: null })
      .sort({ lastSeenAt: -1 }).select('lastSeenAt researchStatus.intakeResearch').lean(),
    Promise.all(memberships.map(account => accountStats(account, startOfJstDay(now)))),
    IntakeLookup.find(scope).sort({ newestOrderAt: -1, _id: 1 }).skip((page - 1) * pageSize).limit(pageSize)
      .select('ownerId type host identity merchant merchantUrl state kind failure shown finishedAt report.summary').lean(),
    IntakeLookup.countDocuments(scope)
  ])
  return { worker: { configured: !!operator, connected: !!agent?.lastSeenAt && +agent.lastSeenAt > +now - 65000,
    intakeResearch: agent?.researchStatus?.intakeResearch === true }, lastPassAt, accounts, page, pageSize, total,
    rows: rows.map(row => ({ id: String(row._id), ownerId: String(row.ownerId), type: row.type, host: row.host,
      identity: row.identity, merchant: row.merchant, merchantUrl: row.merchantUrl, state: row.state, kind: row.kind,
      failure: row.failure, shown: row.shown, finishedAt: row.finishedAt, summary: row.report?.summary })) }
}

export async function repairSiteLookups(ownerId: unknown, reason: unknown) {
  if (typeof reason !== 'string' || !reason) throw createError({ statusCode: 400, statusMessage: 'Choose one failure reason' })
  const ids = await IntakeLookupAccount.distinct('ownerId', { key: /^account:/ })
  const scope = listedScope(ownerId, ids.map(String))
  const updated = await IntakeLookup.updateMany({ ...scope, state: 'failed', failure: reason },
    { $set: { state: 'queued', repeat: true, attempts: 0, workerFailedAt: null, failure: '', queuedAt: new Date() },
      $inc: { revision: 1 } })
  return { queued: updated.modifiedCount }
}

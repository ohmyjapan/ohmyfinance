import { ensureConnection } from '../config/database'
import { IntakeRecord, initializeIntake } from '../models/FinanceIntake'
import { IntakeAuctionPage, IntakeLookup, IntakeLookupAccount, IntakeLookupEvidence, IntakeLookupRequest, initializeIntakeLookups } from '../models/FinanceIntakeLookup'
import { FinanceChatAgent } from '../models/FinanceChat'
import User from '../models/User'
import { createError } from 'h3'
import { intakeLookupKey, queueIntakeLookup } from './financeIntakeLookupService'
import { auctionId, auctionSellerIdentity, capturedTaxPage, orderAddresses, sellerBlock, sellerTarget, websiteBlock, websiteHost, workerFailures } from '../../shared/finance-intake-sellers.mjs'
import { auctionPageKey, queueAuctionPage, readWaitingAuctionPages } from './financeIntakeAuctionPageService'

const batchSize = 500
const overlapMs = 10 * 60 * 1000
const orderProjection = {
  updatedAt: 1, 'values.merchant': 1, 'values.merchantUrl': 1,
  'extra.ファイルの種類': 1, 'extra.出品者区分': 1, 'extra.商品URL（全件）': 1
} as const

type Candidate = { first: number, newest: Date, host: string, identity: string, merchantUrl: string, merchant: string }

async function scanSellers(ownerId: string, orders: any[], websites: Map<string, any>, onlyEnded = false) {
  const sellers = new Map<string, Candidate>(), auctions = new Map<string, Candidate>()
  const remember = (map: Map<string, Candidate>, key: string, candidate: Candidate) => {
    const seen = map.get(key)
    if (!seen || +seen.newest < +candidate.newest) map.set(key, { ...candidate, first: Math.min(seen?.first ?? Infinity, candidate.first) })
  }
  for (const [first, order] of orders.entries()) {
    for (const address of orderAddresses(order)) {
      const host = websiteHost(address)
      if (onlyEnded && !websites.has(host)) continue
      const target = sellerTarget(order, address, websites.get(host))
      const candidate = { first, newest: order.updatedAt, host, identity: '', merchantUrl: address, merchant: order.values?.merchant || '' }
      if (target.kind === 'auction') {
        const id = auctionId(address)
        remember(auctions, auctionPageKey(ownerId, id), { ...candidate, identity: id })
      } else if (target.kind === 'item' || target.kind === 'seller-id') {
        remember(sellers, intakeLookupKey(ownerId, 'seller', host, target.identity), { ...candidate, identity: target.identity,
          merchantUrl: target.kind === 'item' ? target.identity : address })
      }
    }
  }
  let failed = orders.length
  if (auctions.size) {
    const existing = await IntakeAuctionPage.find({ ownerId, key: { $in: [...auctions.keys()] } })
      .select('key newestOrderAt state sellerId').lean()
    const seen = new Map(existing.map(row => [row.key, row]))
    for (const [key, item] of auctions) {
      const page = seen.get(key)
      if (page?.state === 'store') {
        const identity = auctionSellerIdentity(page.sellerId)
        remember(sellers, intakeLookupKey(ownerId, 'seller', item.host, identity), { ...item, identity,
          merchant: page.sellerId, merchantUrl: 'https://' + item.host + '/jp/auction/' + item.identity })
      }
      if (page && +page.newestOrderAt >= +item.newest) continue
      try { await queueAuctionPage(ownerId, item.identity, item.newest) }
      catch (error: any) { failed = Math.min(failed, item.first); console.error('[Finance] intake auction row failed', error?.name || 'Error') }
    }
  }
  if (sellers.size) {
    const existing = await IntakeLookup.find({ ownerId, key: { $in: [...sellers.keys()] } }).select('key newestOrderAt').lean()
    const seen = new Map(existing.map(row => [row.key, +row.newestOrderAt]))
    for (const [key, item] of sellers) {
      if ((seen.get(key) ?? -Infinity) >= +item.newest) continue
      try { await queueIntakeLookup({ ownerId, type: 'seller', host: item.host, identity: item.identity,
        merchant: item.merchant, merchantUrl: item.merchantUrl, newestOrderAt: item.newest }) }
      catch (error: any) { failed = Math.min(failed, item.first); console.error('[Finance] intake seller row failed', error?.name || 'Error') }
    }
  }
  return failed
}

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
    const existing = await IntakeLookup.find({ ownerId, key: { $in: keys } }).select('host newestOrderAt state kind shown correction').lean()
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
    firstFailure = Math.min(firstFailure, await scanSellers(ownerId, orders, new Map(existing.map(row => [row.host, row]))))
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

// A site's result can arrive after its orders have passed the overlap. Revisit the
// account once for all newly settled sites and checkpoint each result only after its
// seller writes succeed. This also picks up sites settled by a previous app version.
async function releaseWaitingSellers(ownerId: string) {
  const settled = await IntakeLookup.find({ ownerId, type: 'website', finishedAt: { $type: 'date' },
    $expr: { $ne: ['$finishedAt', { $ifNull: ['$sellersScannedAt', null] }] } })
    .select('host kind state shown correction finishedAt').lean()
  if (!settled.length) return
  const targets = new Map(settled.filter(row => {
    const kind = row.correction?.kind || row.kind
    return !['自社販売', '個人が出品'].includes(kind)
  }).map(row => [row.host, row]))
  if (targets.size) {
    const cursor = IntakeRecord.find({ ownerId }, orderProjection).lean().cursor()
    const scan = async (batch: any[]) => {
      if (await scanSellers(ownerId, batch, targets, true) < batch.length) throw Error('Seller write failed')
    }
    let batch: any[] = []
    for await (const order of cursor) {
      batch.push(order)
      if (batch.length === batchSize) { await scan(batch); batch = [] }
    }
    if (batch.length) await scan(batch)
  }
  await IntakeLookup.bulkWrite(settled.map(site => ({ updateOne: {
    filter: { _id: site._id, finishedAt: site.finishedAt }, update: { $set: { sellersScannedAt: site.finishedAt } }
  } })))
}

let lastPassAt: Date | null = null
export const intakeSellerLastPass = () => lastPassAt

const startOfJstDay = (date: Date) => new Date(Math.floor((+date + 9 * 3600000) / 86400000) * 86400000 - 9 * 3600000)

// A company correction supplies its own number, including a deliberately blank one.
const displayedNumber = { $cond: [{ $ifNull: ['$correction.private', false] }, '',
  { $cond: [{ $ne: [{ $ifNull: ['$correction.company', ''] }, ''] },
    { $ifNull: ['$correction.number', ''] }, { $ifNull: ['$shown.number', ''] }] }] }

async function readTaxCaptures(ownerIds: any[]) {
  const cursor = IntakeLookup.find({ ownerId: { $in: ownerIds }, state: { $in: ['ready', 'failed'] },
    $or: [{ 'shown.number': { $gt: '' } }, { 'correction.number': { $gt: '' } }],
    $expr: { $and: [{ $ne: [displayedNumber, ''] },
      { $or: [{ $eq: ['$taxScanPending', true] }, { $ne: [displayedNumber, { $ifNull: ['$taxPage.number', ''] }] }] },
      { $ne: [displayedNumber, { $ifNull: ['$taxRequested', ''] }] }] }
  }).select('ownerId revision state shown.number correction evidenceRevision taxScanPending').lean().cursor()
  for await (const row of cursor) {
    const number = row.correction?.company ? row.correction.number : row.shown.number
    const filter = { _id: row._id, ownerId: row.ownerId, revision: row.revision, state: row.state }
    let page = null
    if (!row.correction?.company && typeof row.evidenceRevision === 'number') {
      const revision = row.taxScanPending ? row.evidenceRevision : { $lte: row.evidenceRevision }
      const captures = await IntakeLookupEvidence.find({ lookupId: row._id, revision })
        .sort({ revision: -1 }).select('sources').lean()
      for (const capture of captures) {
        page = capturedTaxPage(number, capture.sources)
        if (page) break
      }
    }
    const fields = page ? { taxPage: page } : { taxRequested: number, taxJobNumber: number,
      state: 'queued', repeat: true, attempts: 0, queuedAt: new Date() }
    await IntakeLookup.updateOne(filter, { $set: { ...fields, taxScanPending: false }, $inc: { revision: 1 } })
  }
}

async function retryWorkerFailures(ownerIds: any[], now: Date) {
  await IntakeLookup.updateMany({
    ownerId: { $in: ownerIds }, state: 'failed', failure: { $in: workerFailures },
    retryStopped: { $ne: true }, finishedAt: { $lt: startOfJstDay(now) }
  }, { $set: { state: 'queued', repeat: true, attempts: 0, queuedAt: now }, $inc: { revision: 1 } })
}

export async function runIntakeSellerPass(intervalMs = 60000) {
  await ensureConnection()
  await initializeIntakeLookups()
  const started = new Date()
  // Piece 2 checkpoints covered websites only. The first seller pass replays those
  // orders through exactly the same paged, restartable scan as a newly listed account.
  await IntakeLookupAccount.updateMany({ key: /^account:/, sellerScanVersion: { $ne: 3 } },
    { $unset: { cursorId: '', markAt: '' }, $set: { sellerScanVersion: 3 } })
  const accounts = await IntakeLookupAccount.find({ key: /^account:/ }).select('ownerId markAt cursorId').lean()
  if (accounts.length) {
    await initializeIntake()
    for (const account of accounts) {
      try { await scanAccount(account, started) }
      catch (error: any) { console.error('[Finance] intake order scan failed', error?.name || 'Error') }
      try { await releaseWaitingSellers(String(account.ownerId)) }
      catch (error: any) { console.error('[Finance] intake waiting sellers failed', error?.name || 'Error') }
    }
    try { await readWaitingAuctionPages(accounts.map(account => account.ownerId), intervalMs) }
    catch (error: any) { console.error('[Finance] intake auction pages failed', error?.name || 'Error') }
    try { await readTaxCaptures(accounts.map(account => account.ownerId)) }
    catch (error: any) { console.error('[Finance] intake tax pages failed', error?.name || 'Error') }
    try { await retryWorkerFailures(accounts.map(account => account.ownerId), started) }
    catch (error: any) { console.error('[Finance] intake worker retries failed', error?.name || 'Error') }
  }
  lastPassAt = started
}

export async function orderSellerBlocks(ownerId: string, records: any[]) {
  if (!await IntakeLookupAccount.exists({ key: 'account:' + ownerId, ownerId })) return null
  const hosts = new Set<string>()
  const sellerKeys = new Set<string>(), pageKeys = new Set<string>()
  for (const record of records) {
    const mainHost = websiteHost(record.values?.merchantUrl)
    if (mainHost) hosts.add(mainHost)
    for (const address of orderAddresses(record)) {
      const host = websiteHost(address)
      if (!host) continue
      hosts.add(host)
      // Include the possible per-item row in the single batched lookup. The website
      // returned by that same query decides whether the order actually displays it.
      const possible = sellerTarget(record, address, { state: 'ready' })
      if ('identity' in possible) sellerKeys.add(intakeLookupKey(ownerId, 'seller', host, possible.identity))
      if (possible.kind === 'auction') pageKeys.add(auctionPageKey(ownerId, auctionId(address)))
    }
  }
  const pages = pageKeys.size ? await IntakeAuctionPage.find({ ownerId, key: { $in: [...pageKeys] } })
    .select('key state sellerKey reason retryable day').lean() : []
  const byPage = new Map(pages.map(page => [page.key, page]))
  for (const page of pages) if (page.sellerKey) sellerKeys.add(page.sellerKey)
  const keys = [...[...hosts].map(host => intakeLookupKey(ownerId, 'website', host)), ...sellerKeys]
  const rows = keys.length ? await IntakeLookup.find({ ownerId, key: { $in: keys } })
    .select('type host key state kind failure shown correction retryStopped taxPage').lean() : []
  const websites = new Map(rows.filter(row => row.type === 'website').map(row => [row.host, row]))
  const sellersByKey = new Map(rows.filter(row => row.type === 'seller').map(row => [row.key, row]))
  return records.map(record => {
    const address = record.values?.merchantUrl || ''
    const website = websiteBlock(address, websites.get(websiteHost(address)), record.values?.purchaseDate)
    const sellers = orderAddresses(record).map(link => {
      const host = websiteHost(link), site = websites.get(host)
      const target = sellerTarget(record, link, site)
      const page = target.kind === 'auction' ? byPage.get(auctionPageKey(ownerId, auctionId(link))) : undefined
      const key = 'identity' in target ? intakeLookupKey(ownerId, 'seller', host, target.identity) : page?.sellerKey
      return sellerBlock(record, link, site, sellersByKey.get(key), page)
    })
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
  const [processed, counts, taxCounts, pageCounts, user] = await Promise.all([
    account.markAt ? IntakeRecord.countDocuments({ ownerId, ...throughMark }) : 0,
    IntakeLookup.aggregate([
      { $match: { ownerId } },
      { $group: { _id: { state: '$state', failure: '$failure' }, count: { $sum: 1 },
        endedToday: { $sum: { $cond: [{ $gte: ['$finishedAt', today] }, 1, 0] } },
        oldest: { $min: { $ifNull: ['$queuedAt', '$createdAt'] } } } }
    ]),
    IntakeLookup.aggregate([{ $match: { ownerId } }, { $project: { number: displayedNumber, taxPage: 1, taxRequested: 1 } },
      { $match: { number: { $ne: '' } } }, { $group: { _id: {
        state: { $cond: [{ $eq: ['$number', '$taxPage.number'] }, '$taxPage.state', 'waiting'] },
        followUp: { $eq: ['$taxRequested', '$number'] }
      }, count: { $sum: 1 } } }]),
    IntakeAuctionPage.aggregate([{ $match: { ownerId } }, { $group: {
      _id: { state: '$state', reason: '$reason' }, count: { $sum: 1 }
    } }]),
    User.findById(ownerId).select('name email').lean()
  ])
  let waiting = 0, oldestWaitingAt: Date | null = null, endedToday = 0
  const failed = []
  for (const group of counts) {
    endedToday += group.endedToday
    if (group._id.state === 'queued') {
      waiting += group.count
      if (!oldestWaitingAt || group.oldest < oldestWaitingAt) oldestWaitingAt = group.oldest
    }
    if (group._id.state === 'failed') failed.push({ reason: group._id.failure, count: group.count })
  }
  let numbersRead = 0, numbersWaiting = 0, readOnFollowUp = 0
  const taxFailures: Record<string, number> = {}
  for (const group of taxCounts) {
    const { state, followUp } = group._id
    if (state === 'waiting') numbersWaiting += group.count
    else if (state === 'registered' || state === 'absent') {
      numbersRead += group.count
      if (followUp) readOnFollowUp += group.count
    } else taxFailures[state] = (taxFailures[state] || 0) + group.count
  }
  return { id: String(ownerId), name: user?.name || user?.email || String(ownerId), processed,
    waiting, oldestWaitingAt, endedToday, failed, numbersWaiting, numbersRead, readOnFollowUp, taxFailures,
    auctionPages: pageCounts.map(group => ({ state: group._id.state, reason: group._id.reason || '', count: group.count })) }
}

export async function developerSites(query: Record<string, unknown>) {
  const memberships = await IntakeLookupAccount.find({ key: /^account:/ }).sort({ key: 1 }).lean()
  const scope = listedScope(query.ownerId, memberships.map(m => String(m.ownerId)))
  if (query.lookupId !== undefined) {
    if (!validId(query.lookupId)) throw missingLookup()
    const row: any = await IntakeLookup.findOne({ ...scope, _id: query.lookupId })
      .select('report evidenceRevision evidenceSlot shown correction taxPage').lean()
    if (!row) throw missingLookup()
    const evidence = typeof row.evidenceRevision === 'number' ? await IntakeLookupEvidence.findOne({
      lookupId: row._id, slot: row.evidenceSlot, revision: row.evidenceRevision
    }).select('sources').lean() : null
    return { detail: { id: String(row._id), report: row.report, shown: row.shown,
      correction: row.correction, taxPage: row.taxPage, sources: evidence?.sources || [] } }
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
  if (reason === 'tax_unread' || reason === 'tax_unrecognised') {
    const updated = await IntakeLookup.updateMany({ ...scope, state: { $in: ['ready', 'failed'] },
      'taxPage.state': reason.slice(4), $expr: { $eq: [displayedNumber, '$taxPage.number'] } }, [
      { $set: { state: 'queued', repeat: true, attempts: 0, queuedAt: new Date(), taxJobNumber: '$taxPage.number',
        taxRequested: '$taxPage.number', taxPage: null, revision: { $add: ['$revision', 1] } } }
    ], { updatePipeline: true })
    return { queued: updated.modifiedCount }
  }
  const updated = await IntakeLookup.updateMany({ ...scope, state: 'failed', failure: reason },
    { $set: { state: 'queued', repeat: true, attempts: 0, workerFailedAt: null, failure: '', queuedAt: new Date() },
      $inc: { revision: 1 } })
  return { queued: updated.modifiedCount }
}

export async function rereadAuctionPages(ownerId: unknown, reason: unknown) {
  if (typeof reason !== 'string' || !reason) throw createError({ statusCode: 400, statusMessage: 'Choose one page failure reason' })
  const ids = await IntakeLookupAccount.distinct('ownerId', { key: /^account:/ })
  const scope = listedScope(ownerId, ids.map(String))
  const updated = await IntakeAuctionPage.updateMany({ ...scope, state: 'unreadable', reason },
    { $set: { state: 'pending' }, $unset: { reason: '', retryable: '', day: '', status: '' } })
  return { queued: updated.modifiedCount }
}

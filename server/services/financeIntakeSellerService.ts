import { ensureConnection } from '../config/database'
import { IntakeRecord, initializeIntake } from '../models/FinanceIntake'
import { IntakeAuctionPage, IntakeLookup, IntakeLookupAccount, IntakeLookupEvidence, IntakeLookupRequest, initializeIntakeLookups } from '../models/FinanceIntakeLookup'
import { FinanceChatAgent } from '../models/FinanceChat'
import User from '../models/User'
import { createError } from 'h3'
import { intakeLookupKey, ordinaryLookupState, queueIntakeLookup } from './financeIntakeLookupService'
import { auctionId, auctionSellerIdentity, capturedTaxPage, lookupRetryLimit, orderAddresses, sellerBlock, sellerTarget, taxPageAddress, websiteBlock, websiteHost, withKnown, workerFailures } from '../../shared/finance-intake-sellers.mjs'
import { auctionPageKey, queueAuctionPage, readWaitingAuctionPages } from './financeIntakeAuctionPageService'
import { sellerBusinessKind } from '../../shared/finance-intake-sellers.mjs'
import { addOrderCustomerLists, runCustomerListPass } from './financeCustomerListService'
import { currentListLoads, dropStaleListKnown, ensureNumberRows, feedListKnown, knownChangedSince, knownItemKey, readKnown, setAsideListSite,
  type KnownAnswer, type KnownItem } from './financeKnownNumberService'
import { digest } from '../../shared/amex.mjs'
import { normalizeMerchant } from '../../shared/finance-draft.mjs'

const batchSize = 500
const overlapMs = 10 * 60 * 1000
// A failed lookup is tried again this long after each failure.
const retryWaitMs = 12 * 3600000
const orderProjection = {
  createdAt: 1, updatedAt: 1, 'values.merchant': 1, 'values.merchantUrl': 1,
  'extra.ファイルの種類': 1, 'extra.出品者区分': 1, 'extra.商品URL（全件）': 1
} as const

type Candidate = { first: number, createdAt: Date, updatedAt: Date, host: string, identity: string, merchantUrl: string, merchant: string }

// Rank first discoveries by last write. For an existing row, only a newer order
// can advance its address or retry its seller, even when several orders share the key.
function newestCandidate(items: Candidate[], previous?: Date) {
  let newest: Candidate | undefined
  for (const item of items) {
    if (previous && item.createdAt <= previous) continue
    if (!newest || item.updatedAt > newest.updatedAt) newest = item
  }
  return newest
}

const registryHost = new URL(taxPageAddress('')).hostname

// The shop names this account's orders carry for one site. More than one means the
// site is a mall, and a single list row cannot answer for every shop on it.
async function namesSeveralShops(ownerId: string, host: string) {
  const address = '^https://' + host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?::\\d+)?(?:[/?#]|$)'
  const names: string[] = await IntakeRecord.distinct('values.merchant', { ownerId, 'values.merchantUrl': { $regex: address, $options: 'i' } })
  return new Set(names.map(name => normalizeMerchant(name)).filter(Boolean)).size > 1
}

// What the store of known numbers answers for each site, for this account. A site a
// customer list answers passes the mall rule first; a site set aside answers for nobody.
async function knownSites(ownerId: string, hosts: string[]) {
  const sites = new Map<string, KnownAnswer>()
  const known = await readKnown(ownerId, hosts.map(host => ({ type: 'website' as const, host })))
  for (const host of hosts) {
    const entry = known.get(knownItemKey('website', host))
    if (!entry) continue
    if (entry.pool === 'list' && await namesSeveralShops(ownerId, host)) {
      await setAsideListSite(host)
      continue
    }
    sites.set(host, entry)
  }
  return sites
}

async function scanSellers(ownerId: string, orders: any[], websites: Map<string, any>, onlyEnded = false) {
  const sellers = new Map<string, Candidate[]>(), auctions = new Map<string, Candidate[]>()
  const remember = (map: Map<string, Candidate[]>, key: string, candidate: Candidate) => {
    const items = map.get(key)
    if (items) items.push(candidate)
    else map.set(key, [candidate])
  }
  // The store answers before the account's own row is read: a site it knows as own
  // goods gets no seller lookup, and a known mall site gives each shop its own.
  const ended = onlyEnded ? new Set(websites.keys()) : null
  const scanned = new Set<string>()
  for (const order of orders) for (const address of orderAddresses(order)) {
    const host = websiteHost(address)
    if (host && (!ended || ended.has(host))) scanned.add(host)
  }
  const knownSite = await readKnown(ownerId, [...scanned].map(host => ({ type: 'website' as const, host })))
  websites = new Map([...scanned].map(host => [host, withKnown(websites.get(host), knownSite.get(knownItemKey('website', host)))]))
  for (const [first, order] of orders.entries()) {
    for (const address of orderAddresses(order)) {
      const host = websiteHost(address)
      if (ended && !ended.has(host)) continue
      const target = sellerTarget(order, address, websites.get(host))
      const candidate = { first, createdAt: order.createdAt, updatedAt: order.updatedAt, host, identity: '', merchantUrl: address, merchant: order.values?.merchant || '' }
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
    for (const [key, items] of auctions) {
      const page = seen.get(key)
      if (page?.state === 'store') {
        const identity = auctionSellerIdentity(page.sellerId)
        for (const item of items) remember(sellers, intakeLookupKey(ownerId, 'seller', item.host, identity), { ...item, identity,
          merchant: page.sellerId, merchantUrl: 'https://' + item.host + '/jp/auction/' + item.identity })
      }
      const item = newestCandidate(items, page?.newestOrderAt)
      if (!item) continue
      try { await queueAuctionPage(ownerId, item.identity, item.updatedAt, item.createdAt) }
      catch (error: any) { failed = Math.min(failed, items[0].first); console.error('[Finance] intake auction row failed', error?.name || 'Error') }
    }
  }
  if (sellers.size) {
    const existing = await IntakeLookup.find({ ownerId, key: { $in: [...sellers.keys()] } })
      .select('key newestOrderAt state shown.state shown.company correction.operationId').lean()
    const seen = new Map(existing.map(row => [row.key, row]))
    // A seller another account already found is not searched again. The order shows the
    // stored number, and this account gets the number row that reads its tax-office page.
    // The same holds for a seller whose row here holds no answer of its own (a failed
    // lookup): the order shows the stored seller over that row, so it needs the number row too.
    const ownAnswer = (row: any) => row?.correction || row?.shown?.company || row?.shown?.state === 'private'
    const unanswered = [...sellers].filter(([key]) => !ownAnswer(seen.get(key))).map(([, items]) => items[0])
    const knownSeller = await readKnown(ownerId, unanswered.map(item => ({ type: 'seller' as const, host: item.host, identity: item.identity })))
    const answered: Candidate[] = [], numbers: string[] = []
    for (const [key, items] of sellers) {
      const prior = seen.get(key)
      const stored = knownSeller.get(knownItemKey('seller', items[0].host, items[0].identity))
      if (stored && withKnown(prior as any, stored)?.known) {
        answered.push(...items)
        numbers.push(stored.number)
        if (!prior) continue
      }
      try {
        // A correction can create this row before the site's rule requires any
        // seller lookup. Once withdrawn, the first automatic lookup is still due.
        if (prior?.state === 'ready' && !prior.shown && !prior.correction) {
          await IntakeLookup.updateOne({ ownerId, key, state: 'ready', shown: null, correction: null },
            { $set: { state: 'queued', attempts: 0, repeat: false, queuedAt: new Date() }, $inc: { revision: 1 } })
        }
        const item = newestCandidate(items, prior?.newestOrderAt)
        if (item) await queueIntakeLookup({ ownerId, type: 'seller', host: item.host, identity: item.identity,
          merchant: item.merchant, merchantUrl: item.merchantUrl, newestOrderAt: item.updatedAt, orderCreatedAt: item.createdAt })
      }
      catch (error: any) {
        for (const item of items) failed = Math.min(failed, item.first)
        console.error('[Finance] intake seller row failed', error?.name || 'Error')
      }
    }
    try { await ensureNumberRows(ownerId, numbers, intakeLookupKey) }
    catch (error: any) {
      for (const item of answered) failed = Math.min(failed, item.first)
      console.error('[Finance] intake number row failed', error?.name || 'Error')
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
    // Pools 1 and 2 before pool 3. The customer lists feed the store, and a site the
    // store answers is not searched unless this account already has a row for it.
    await feedListKnown([...hosts.keys()])
    const known = await knownSites(ownerId, [...hosts.keys()])
    // The number row is for an account that shows the stored number. An account whose
    // own row answers reads the tax-office page through that row.
    const own = new Map<string, any>(existing.map(row => [row.host, row]))
    await ensureNumberRows(ownerId, [...known].filter(([host, entry]) => withKnown(own.get(host), entry)?.known)
      .map(([, entry]) => entry.number), intakeLookupKey)
    for (const [host, { first, newest }] of hosts) {
      const entry = known.get(host)
      if (entry && !seen.has(host)) continue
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
  const settled = await IntakeLookup.find({ ownerId, type: 'website',
    $or: [{ finishedAt: { $type: 'date' } }, { sortChangedAt: { $type: 'date' } }],
    $expr: { $ne: [{ $max: ['$finishedAt', '$sortChangedAt'] }, { $ifNull: ['$sellersScannedAt', null] }] } })
    .select('host kind state shown correction finishedAt sortChangedAt').lean()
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
    filter: { _id: site._id, finishedAt: site.finishedAt ?? null, sortChangedAt: site.sortChangedAt ?? null },
    update: { $set: { sellersScannedAt: new Date(Math.max(+(site.finishedAt || 0), +(site.sortChangedAt || 0))) } }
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
  const cursor = IntakeLookup.find({ ownerId: { $in: ownerIds }, $and: [{ $or: [
    { state: { $in: ['ready', 'failed'] } }, { state: 'queued', 'correction.number': { $gt: '' }, taxJobNumber: null }
  ] }],
    $or: [{ 'shown.number': { $gt: '' } }, { 'correction.number': { $gt: '' } }],
    $expr: { $and: [{ $ne: [displayedNumber, ''] },
      { $or: [{ $and: [{ $eq: ['$taxScanPending', true] }, { $eq: [{ $ifNull: ['$correction.company', ''] }, ''] }] },
        { $ne: [displayedNumber, { $ifNull: ['$taxPage.number', ''] }] }] },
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
      taxResumeLookup: row.state === 'queued', state: 'queued', repeat: true, attempts: 0, queuedAt: new Date() }
    await IntakeLookup.updateOne(filter, { $set: { ...fields, taxScanPending: false }, $inc: { revision: 1 } })
  }
}

// The one finished lookup the retry below takes: a seller whose page was read and named no company.
const noCompanySeller = { state: 'ready', type: 'seller', 'shown.state': 'no-company' }

// A failed lookup is tried again by itself. A failure of the worker itself during an outage
// is retried after the JST day changes and is not counted. Every other failure, and an outage
// that another delivered report has ended for this row, is retried 12 hours after each failure,
// `lookupRetryLimit` times in all. No retry opens a site or seller the store of known numbers
// answers, and one site or seller is retried for one listed account at a time. Nor is a seller
// the scan queued retried while its site sells its own goods: the site's company is the seller.
// A seller lookup that finished with no company found follows the counted rule: the same wait,
// the same count (tries already spent on failures included) and the same holds. Every other
// finished lookup is an answer and stays as it is.
async function retryFailedLookups(ownerIds: any[], now: Date) {
  const waited = new Date(+now - retryWaitMs)
  const due = await IntakeLookup.find({
    ownerId: { $in: ownerIds }, state: { $in: ['failed', 'ready'] },
    $or: [{
      state: 'failed', failure: { $in: workerFailures },
      retryStopped: { $ne: true }, finishedAt: { $lt: startOfJstDay(now) }
    }, {
      $or: [{ state: 'failed', $or: [{ failure: { $nin: workerFailures } }, { retryStopped: true }] }, noCompanySeller],
      retries: { $not: { $gte: lookupRetryLimit } },
      finishedAt: { $lte: waited }
    }]
  }).select('ownerId type host identity state failure retryStopped revision retries correction.operationId').sort({ finishedAt: 1, _id: 1 }).lean()
  if (!due.length) return
  const site = (row: any) => knownItemKey(row.type, row.host, row.identity || '')
  // The same site or seller in any listed account: waiting, being searched, or failed or finished without a company within the wait.
  const keys = new Set<string>()
  for (const row of due) for (const ownerId of ownerIds) keys.add(intakeLookupKey(String(ownerId), row.type, row.host, row.identity || ''))
  const others = await IntakeLookup.find({ key: { $in: [...keys] }, _id: { $nin: due.map(row => row._id) },
    $or: [{ state: { $in: ['queued', 'working'] } }, { state: 'failed', finishedAt: { $gt: waited } },
      { ...noCompanySeller, finishedAt: { $gt: waited } }] }).select('type host identity').lean()
  const busy = new Set(others.map(site))
  const answered = new Set<string>()
  for (const ownerId of new Set(due.map(row => String(row.ownerId)))) {
    const mine = due.filter(row => String(row.ownerId) === ownerId && (row.type === 'website' || row.type === 'seller'))
    // A seller the customer asked for keeps its tries: its order line shows the failure and promises the retry.
    const scanned = mine.filter(row => row.type === 'seller' && !row.correction)
    const hosts = [...new Set(scanned.map(row => row.host))]
    const known = await readKnown(ownerId, [...mine.map(row => ({ type: row.type, host: row.host, identity: row.identity || '' })),
      ...hosts.map(host => ({ type: 'website' as const, host }))])
    for (const row of mine) if (known.has(site(row))) answered.add(String(row._id))
    if (hosts.length) {
      const sites = await IntakeLookup.find({ ownerId, key: { $in: hosts.map(host => intakeLookupKey(ownerId, 'website', host)) } })
        .select('host kind shown correction').lean()
      const own = new Map<string, any>(sites.map(row => [row.host, row]))
      // The test the scan and the order page use: an address with a fixed ruling is never the site's own sale.
      for (const row of scanned) {
        const shop = withKnown(own.get(row.host), known.get(knownItemKey('website', row.host)))
        if (sellerTarget({}, row.identity || '', shop).kind === 'own') answered.add(String(row._id))
      }
    }
  }
  for (const row of due) {
    const item = site(row)
    if (busy.has(item)) continue
    if (answered.has(String(row._id))) continue
    // A person may have queued the row since the read: state and revision are compared again.
    const counted = !workerFailures.includes(row.failure) || row.retryStopped === true
    const updated = await IntakeLookup.updateOne({ _id: row._id, state: row.state, revision: row.revision },
      { $set: { state: 'queued', repeat: true, attempts: 0, queuedAt: now }, $inc: counted ? { revision: 1, retries: 1 } : { revision: 1 } })
    if (updated.modifiedCount) busy.add(item)
  }
}

// A site that finished without saying who sells there keeps its items waiting. It is
// searched once more on the next JST day. A site whose search failed follows the rule above.
async function retrySites(ownerIds: any[], now: Date) {
  const today = startOfJstDay(now)
  await IntakeLookup.updateMany({
    ownerId: { $in: ownerIds }, type: 'website', 'correction.kind': null, siteRetried: { $ne: true }, finishedAt: { $lt: today },
    state: 'ready', kind: { $in: ['', null] }
  }, { $set: { state: 'queued', repeat: true, attempts: 0, queuedAt: now, siteRetried: true }, $inc: { revision: 1 } })
}

// A newly loaded customer list can answer orders that were already scanned, or stop
// answering them. Every listed account is replayed once, as the version replay does,
// and the list entries no current list holds are retired.
async function followListLoads() {
  const loads = await currentListLoads()
  const stamp = digest(JSON.stringify(loads.map(load => String(load.loadId)).sort()))
  const reset = await IntakeLookupAccount.updateMany({ key: /^account:/, knownListStamp: { $ne: stamp } },
    { $unset: { cursorId: '', markAt: '' }, $set: { knownListStamp: stamp } })
  if (reset.modifiedCount) await dropStaleListKnown(loads.map(load => load.loadId))
}

// Rows the scan itself queued leave the queue once the store answers them. A row the
// customer re-read or corrected, a retry and a tax-office read are never withdrawn, and
// a row a worker has claimed stays: state and revision are compared again on the delete.
async function withdrawAnswered(ownerId: string, hosts: string[], known: Map<string, KnownAnswer>, own: Map<string, any>) {
  const queued = await IntakeLookup.find({ ownerId, type: { $in: ['website', 'seller'] }, host: { $in: hosts }, state: 'queued',
    repeat: false, correction: null, correctionOperations: null, taxJobNumber: null }).select('type host identity revision').lean()
  if (!queued.length) return
  const knownSeller = await readKnown(ownerId, queued.filter(row => row.type === 'seller')
    .map(row => ({ type: 'seller' as const, host: row.host, identity: row.identity || '' })))
  for (const row of queued) {
    const entry = known.get(row.host), site: any = withKnown(own.get(row.host), entry)
    const answered = row.type === 'website' ? !!entry?.kind
      : knownSeller.has(knownItemKey('seller', row.host, row.identity || '')) || (site?.correction?.kind || site?.kind) === '自社販売'
    if (answered) await IntakeLookup.deleteOne({ _id: row._id, state: 'queued', revision: row.revision })
  }
}

// One account follows the sites whose stored answer changed: answered rows leave the
// queue, a mall site answered from the store still gives each shop its search, and a
// site whose answer was removed or set aside is searched where the account orders there.
async function applyKnownChanges(ownerId: string, hosts: string[]) {
  const changed = new Set(hosts)
  const known = await knownSites(ownerId, hosts)
  const rows = await IntakeLookup.find({ ownerId, key: { $in: hosts.map(host => intakeLookupKey(ownerId, 'website', host)) } })
    .select('host state kind shown correction').lean()
  const own = new Map<string, any>(rows.map(row => [row.host, row]))
  await withdrawAnswered(ownerId, hosts, known, own)
  const targets = new Map<string, any>(hosts.map(host => [host, own.get(host)]))
  const ordered = new Map<string, Date>()
  const scan = async (batch: any[]) => {
    for (const order of batch) for (const address of [order.values?.merchantUrl, ...orderAddresses(order)]) {
      const host = websiteHost(address)
      if (changed.has(host) && !(+ordered.get(host)! >= +order.updatedAt)) ordered.set(host, order.updatedAt)
    }
    if (await scanSellers(ownerId, batch, targets, true) < batch.length) throw Error('Seller write failed')
  }
  let batch: any[] = []
  for await (const order of IntakeRecord.find({ ownerId }, orderProjection).lean().cursor()) {
    batch.push(order)
    if (batch.length === batchSize) { await scan(batch); batch = [] }
  }
  if (batch.length) await scan(batch)
  await ensureNumberRows(ownerId, [...ordered.keys()].filter(host => withKnown(own.get(host), known.get(host))?.known)
    .map(host => known.get(host)!.number), intakeLookupKey)
  for (const [host, newest] of ordered) {
    if (known.has(host) || own.has(host)) continue
    await queueIntakeLookup({ ownerId, type: 'website', host, identity: '', newestOrderAt: newest,
      merchant: '', merchantUrl: 'https://' + host + '/' })
  }
}

// Each membership remembers the newest store entry it has followed. With no newer
// entry the pass does nothing here and reads no lookup. An entry written while a pass
// runs is followed once more by the next pass.
async function followKnownChanges(started: Date) {
  const members = await IntakeLookupAccount.find({ key: /^account:/ }).select('ownerId knownSeenAt').lean()
  if (!members.length) return
  const changed = await knownChangedSince(new Date(Math.min(...members.map(member => +(member.knownSeenAt || 0)))))
  for (const member of members) {
    const mine = changed.filter(entry => +entry.updatedAt > +(member.knownSeenAt || 0))
    if (!mine.length) continue
    try {
      await applyKnownChanges(String(member.ownerId), [...new Set(mine.map(entry => entry.host))])
      const newest = Math.max(...mine.map(entry => +entry.updatedAt))
      await IntakeLookupAccount.updateOne({ _id: member._id }, { $set: { knownSeenAt: new Date(Math.min(newest, +started - 1)) } })
    } catch (error: any) { console.error('[Finance] intake known numbers failed', error?.name || 'Error') }
  }
}

export async function runIntakeSellerPass(intervalMs = 60000) {
  const started = new Date()
  await ensureConnection()
  await initializeIntakeLookups()
  // Piece 2 checkpoints covered websites only. The first seller pass replays those
  // orders through exactly the same paged, restartable scan as a newly listed account.
  await IntakeLookupAccount.updateMany({ key: /^account:/, sellerScanVersion: { $ne: 3 } },
    { $unset: { cursorId: '', markAt: '' }, $set: { sellerScanVersion: 3 } })
  try { await followListLoads() }
  catch (error: any) { console.error('[Finance] intake list loads failed', error?.name || 'Error') }
  const accounts = await IntakeLookupAccount.find({ key: /^account:/ }).select('ownerId markAt cursorId').lean()
  if (accounts.length) {
    await initializeIntake()
    for (const account of accounts) {
      try { await scanAccount(account, started) }
      catch (error: any) { console.error('[Finance] intake order scan failed', error?.name || 'Error') }
      try { await releaseWaitingSellers(String(account.ownerId)) }
      catch (error: any) { console.error('[Finance] intake waiting sellers failed', error?.name || 'Error') }
    }
    try { await followKnownChanges(started) }
    catch (error: any) { console.error('[Finance] intake known numbers failed', error?.name || 'Error') }
    try { await readWaitingAuctionPages(accounts.map(account => account.ownerId), intervalMs, started) }
    catch (error: any) { console.error('[Finance] intake auction pages failed', error?.name || 'Error') }
    try { await readTaxCaptures(accounts.map(account => account.ownerId)) }
    catch (error: any) { console.error('[Finance] intake tax pages failed', error?.name || 'Error') }
    try { await retryFailedLookups(accounts.map(account => account.ownerId), started) }
    catch (error: any) { console.error('[Finance] intake worker retries failed', error?.name || 'Error') }
    try { await retrySites(accounts.map(account => account.ownerId), started) }
    catch (error: any) { console.error('[Finance] intake site retries failed', error?.name || 'Error') }
    for (const account of accounts) {
      try { await runCustomerListPass(String(account.ownerId), intakeLookupKey) }
      catch (error: any) { console.error('[Finance] intake customer list pass failed', error?.name || 'Error') }
    }
  }
  lastPassAt = started
}

// A customer can correct a seller even when the automatic rule currently says private
// or self-sale. The page's Seller ID, the file's Seller ID, or the item URL identifies it.
function sellerIdentity(record: any, address: string, page?: any) {
  if (!websiteHost(address)) return ''
  if (page?.sellerId) return auctionSellerIdentity(page.sellerId)
  if (auctionId(address) && record.extra?.['ファイルの種類'] === 'オークション送金リスト' && record.values?.merchant) {
    return auctionSellerIdentity(record.values.merchant)
  }
  const url = new URL(address)
  return url.origin + url.pathname + url.search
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
      sellerKeys.add(intakeLookupKey(ownerId, 'seller', host, sellerIdentity(record, address)))
      const possible = sellerTarget(record, address)
      if (possible.kind === 'auction') pageKeys.add(auctionPageKey(ownerId, auctionId(address)))
    }
  }
  const pages = pageKeys.size ? await IntakeAuctionPage.find({ ownerId, key: { $in: [...pageKeys] } })
    .select('key state sellerId sellerKey reason retryable day').lean() : []
  const byPage = new Map(pages.map(page => [page.key, page]))
  for (const page of pages) if (page.sellerKey) sellerKeys.add(page.sellerKey)
  // The store of known numbers is read before the account's rows. Its numbers ride in
  // the one lookup read below as this account's number rows, which hold the tax-office page.
  const items: KnownItem[] = [...hosts].map(host => ({ type: 'website', host }))
  for (const record of records) {
    for (const address of orderAddresses(record)) {
      const host = websiteHost(address)
      if (!host) continue
      const page = byPage.get(auctionPageKey(ownerId, auctionId(address)))
      for (const identity of new Set([sellerIdentity(record, address), sellerIdentity(record, address, page)])) items.push({ type: 'seller', host, identity })
    }
  }
  const known = await readKnown(ownerId, items)
  const numberKeys = [...new Set([...known.values()].map(entry => entry.number).filter(Boolean))]
    .map(number => intakeLookupKey(ownerId, 'number', registryHost, number))
  const keys = [...[...hosts].map(host => intakeLookupKey(ownerId, 'website', host)), ...sellerKeys, ...numberKeys]
  const rows = keys.length ? await IntakeLookup.find({ ownerId, key: { $in: keys } })
    .select('type host key revision state kind failure shown finishedAt correction.company correction.number correction.private correction.kind correction.day correction.business correction.reread correction.at retryStopped retries taxPage taxJobNumber siteRetried').lean() : []
  const websites = new Map(rows.filter(row => row.type === 'website').map(row => [row.host, row]))
  const sellersByKey = new Map(rows.filter(row => row.type === 'seller').map(row => [row.key, row]))
  const taxPages = new Map(rows.filter(row => row.type === 'number' && row.taxPage).map(row => [row.taxPage.number, row.taxPage]))
  // The account's own row wins when it holds an answer; otherwise the stored entry stands in.
  // lookupKey and revision below always describe the real row, which a correction writes to.
  const answered = (row: any, entry?: KnownAnswer) => withKnown(row, entry && { ...entry,
    taxPage: taxPages.get(entry.number) ?? (row?.taxPage?.number === entry.number ? row.taxPage : undefined) })
  const sites = new Map([...hosts].map(host => [host, answered(websites.get(host), known.get(knownItemKey('website', host)))]))
  const blocks = records.map(record => {
    const address = record.values?.merchantUrl || ''
    const mainHost = websiteHost(address), siteRow = websites.get(mainHost)
    const website = { ...websiteBlock(address, sites.get(mainHost), record.values?.purchaseDate),
      ...(mainHost ? { lookupKey: intakeLookupKey(ownerId, 'website', mainHost), revision: siteRow?.revision ?? -1 } : {}) }
    const sellers = orderAddresses(record).map(link => {
      const host = websiteHost(link), site = sites.get(host)
      const target = sellerTarget(record, link, site)
      const page = target.kind === 'auction' ? byPage.get(auctionPageKey(ownerId, auctionId(link))) : undefined
      const identity = sellerIdentity(record, link, page)
      const key = identity && intakeLookupKey(ownerId, 'seller', host, identity)
      const sellerRow = sellersByKey.get(key)
      const seller = answered(sellerRow, identity ? known.get(knownItemKey('seller', host, identity)) : undefined)
      return { ...sellerBlock(record, link, site, seller, page as any),
        ...(key ? { lookupKey: key, revision: sellerRow?.revision ?? -1, address: link, identity } : {}) }
    })
    return { website, sellers }
  })
  return addOrderCustomerLists(ownerId, records, blocks, intakeLookupKey, (record, link, party) => {
    const site = websites.get(websiteHost(link))
    return { site, mainSite: websites.get(websiteHost(record.values?.merchantUrl)), seller: sellersByKey.get(party.lookupKey || ''),
      own: sellerTarget(record, link, site).kind === 'own',
      business: sellerBusinessKind(record, link, site, byPage.get(auctionPageKey(ownerId, auctionId(link)))) }
  })
}

const validId = (value: unknown): value is string => typeof value === 'string' && /^[a-f\d]{24}$/i.test(value)

export async function correctionMarker(ownerId: string, key: string, operation: { operationId: string, name: string }) {
  const row = await IntakeLookup.findOne({ ownerId, key, correctionOperations: { $elemMatch: operation } })
    .select({ correctionOperations: { $elemMatch: operation } }).lean()
  const marker = row?.correctionOperations?.[0]
  return marker ? { recordId: marker.recordId, lookupId: String(row._id), revision: marker.revision } : null
}

const correctionConflict = () => createError({ statusCode: 409, statusMessage: 'Read the current order and lookup revision again' })

async function usesScheduledSeller(ownerId: string, record: any, link: string, identity: string) {
  const host = websiteHost(link)
  const [site, known] = await Promise.all([
    IntakeLookup.findOne({ ownerId, key: intakeLookupKey(ownerId, 'website', host) })
      .select('kind correction state shown.state shown.company shown.number').lean<any>(),
    readKnown(ownerId, host ? [{ type: 'website', host }] : [])
  ])
  const automatic = sellerTarget(record, link, withKnown(site, known.get(knownItemKey('website', host))))
  return 'identity' in automatic || (automatic.kind === 'auction' && identity.startsWith('seller-id:'))
}

export async function correctIntakeParty(ownerId: string, record: any, args: any, operation: { operationId: string, name: string }) {
  const blocks = await orderSellerBlocks(ownerId, [record])
  if (!blocks) throw createError({ statusCode: 403, statusMessage: 'Account is not listed for lookups' })
  const website = args.block === 'website'
  const targets = website ? [blocks[0].website] : blocks[0].sellers
  const target = targets.find(party => party.lookupKey === args.lookupKey)
  if (!target || target.revision !== args.revision) throw correctionConflict()
  const key = args.lookupKey, change = args.change
  if ((change === 'kind' && (!website || !args.kind)) ||
      (website && ['private', 'business'].includes(change)) || (change === 'company' && !args.company?.trim())) {
    throw createError({ statusCode: 400, statusMessage: 'Choose the corresponding order block and correction fields' })
  }
  const row = await IntakeLookup.findOne({ ownerId, key }).select('revision correction state kind shown taxPage taxJobNumber taxResumeLookup lookupTaxPage').lean()
  if ((row?.revision ?? -1) !== args.revision) throw correctionConflict()
  const now = new Date(), revision = args.revision + 1, recordId = record.id
  const marker = { ...operation, revision, recordId }
  const day = new Date(+now + 9 * 3600000).toISOString().slice(0, 10)
  const previous = { text: target.text, kind: row?.correction?.kind || row?.kind || '' }
  const stamp = { by: ownerId, day, at: now, operationId: operation.operationId, before: previous }
  const fields: Record<string, any> = {}
  const link = 'address' in target ? target.address : record.values.merchantUrl
  const identity = 'identity' in target ? target.identity || '' : ''
  if (change === 'kind') {
    fields.correction = { ...row?.correction, ...stamp, kind: args.kind }
  } else if (change === 'undo') {
    fields.correction = null
  } else if (change !== 'reread') {
    fields.correction = { ...stamp, ...(row?.correction?.kind ? { kind: row.correction.kind } : {}) }
    if (change === 'company') Object.assign(fields.correction, { company: args.company.trim(), number: args.number || '' })
    if (change === 'private') fields.correction.private = true
    if (change === 'business') fields.correction.business = true
  }
  if ((fields.correction?.kind || '') !== (row?.correction?.kind || '') && change !== 'reread') fields.sortChangedAt = now

  // A customer-supplied number gets its own capture. Taking it back restores the
  // original number's copy, even if both evidence slots have since been reused.
  if (change === 'company' || change === 'private' || change === 'business' || change === 'undo') {
    if (row?.taxPage?.number && row.taxPage.number === row.shown?.number) fields.lookupTaxPage = row.taxPage
    const basePage = fields.lookupTaxPage || row?.lookupTaxPage
    fields.taxPage = change === 'undo' && basePage?.number && basePage.number === row?.shown?.number ? basePage : null
    fields.taxRequested = ''
    fields.taxScanPending = change === 'undo' && !fields.taxPage && !!row?.shown?.number
    // Retire an in-flight job for the previous displayed number. An ordinary
    // lookup keeps its lease and may still publish the underlying result.
    if (row?.taxJobNumber) Object.assign(fields, { ...ordinaryLookupState(row), attempts: 0,
      lease: null, leaseUntil: null, agentId: null, taxJobNumber: null, taxResumeLookup: false })
  }
  if (change === 'undo' && !website && !row?.shown && (fields.state || row?.state) === 'ready') {
    if (await usesScheduledSeller(ownerId, record, link, identity)) {
      Object.assign(fields, { state: 'queued', queuedAt: now, attempts: 0, repeat: false })
    }
  }
  if (change === 'reread' && !website && !row?.correction && !await usesScheduledSeller(ownerId, record, link, identity)) {
    fields.correction = { ...stamp, reread: true }
  }
  if (change === 'business' || change === 'reread') {
    Object.assign(fields, { state: 'queued', queuedAt: now, repeat: true, attempts: 0, failure: '', workerFailedAt: null,
      retryStopped: false, lease: null, leaseUntil: null, agentId: null, taxJobNumber: null })
    if (change === 'reread' && row?.correction?.number) {
      fields.taxJobNumber = fields.taxRequested = row.correction.number
      fields.taxResumeLookup = row.taxJobNumber ? !!row.taxResumeLookup : ['queued', 'working'].includes(row.state)
    }
  }

  if (row) {
    const result = await IntakeLookup.updateOne({ key, ownerId, revision: args.revision, 'correctionOperations.operationId': { $ne: operation.operationId } },
      { $set: fields, $inc: { revision: 1 }, $push: { correctionOperations: marker } })
    if (!result.matchedCount) throw correctionConflict()
  } else {
    const host = websiteHost(link)
    try {
      await IntakeLookup.create({ key, ownerId, type: args.block, host,
        identity, merchantUrl: website ? 'https://' + host + '/' : identity?.startsWith('seller-id:') ? link : identity,
        merchant: website ? '' : record.values.merchant || '', newestOrderAt: record.updatedAt, queuedAt: now,
        state: website ? 'queued' : 'ready', ...fields, revision, correctionOperations: [marker] })
    } catch (error: any) { if (error.code === 11000) throw correctionConflict(); throw error }
  }
  return { recordId, block: args.block, revision }
}

const missingLookup = () => createError({ statusCode: 404, statusMessage: 'Listed account or lookup not found' })

function listedScope(ownerId: unknown, ids: string[]) {
  if (ownerId === undefined) return { ownerId: { $in: ids } }
  if (!validId(ownerId) || !ids.includes(ownerId)) throw missingLookup()
  return { ownerId }
}

export async function recordSiteRequest(actorId: string, method: string, path: string, ownerId: unknown, reason: unknown) {
  await ensureConnection()
  await IntakeLookupRequest.create({ actorId, method, path, at: new Date(),
    ownerId: validId(ownerId) ? ownerId : undefined, reason: typeof reason === 'string' ? reason.slice(0, 500) : undefined })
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

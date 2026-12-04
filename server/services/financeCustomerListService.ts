import { createServer } from 'node:net'
import { randomUUID } from 'node:crypto'
import { Types } from 'mongoose'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as XLSX from 'xlsx'
import { digest } from '../../shared/amex.mjs'
import { CustomerListError, applyListStanding, exactListMatch, indexCustomerListRows, orderCustomerList, orderStoreName,
  readCustomerListSheet, usableListNumber, pairingCounts, statementNames, chooseOrderFits, listPageNumber, type FitOrder, type OrderFit, type ListCardImport,
  type ListColumn, type ListStatement, type ListMatchRow, type StandingContext } from '../../shared/finance-customer-list.mjs'
import { normalizeMerchant } from '../../shared/finance-draft.mjs'
import { auctionId, orderAddresses, sellerBusinessKind, taxPageAddress, websiteHost, type DisplayRow, type OrderPartyBlock } from '../../shared/finance-intake-sellers.mjs'
import { CustomerListLoad as Loads, CustomerListRow as Rows, CustomerListPair as Pairs, CustomerListFit as Fits } from '../models/FinanceCustomerList'
import { FinancialAccount, FinanceImport } from '../models/Finance'
import { IntakeAuctionPage, IntakeLookup, IntakeLookupAccount } from '../models/FinanceIntakeLookup'
import { IntakeRecord } from '../models/FinanceIntake'
import { BankAccount, PaymentMatch } from '../models/FinancePaymentMatch'

export const CUSTOMER_LIST_MAX_BYTES = 10 * 1024 * 1024
type LoadInput = { ownerId: string, filename: string } & (
  { source: 'command', bytes: Buffer, apply: boolean, smaller?: boolean } |
  { source: 'route', bytes: () => Promise<Buffer>, apply: true, smaller?: never }
)

export async function requireListAccount(ownerId: string) {
  if (!await IntakeLookupAccount.exists({ ownerId, key: 'account:' + ownerId })) {
    throw new CustomerListError('Account not found', 404)
  }
}

export function currentCustomerList(ownerId: string) {
  return Loads.findOne({ ownerId, finishedAt: { $type: 'date' } }).sort({ finishedAt: -1, _id: -1 }).lean().exec()
}

function loadDay(finishedAt: Date) {
  return new Date(finishedAt.getTime() + 9 * 3600000).toISOString().slice(0, 10)
}

export async function customerListStatus(ownerId: string) {
  await requireListAccount(ownerId)
  const load = await currentCustomerList(ownerId)
  return { day: load?.finishedAt ? loadDay(load.finishedAt) : null, counts: load?.counts ?? null }
}

export async function showCustomerListPairs(ownerId: string) {
  await requireListAccount(ownerId)
  const [cards, orders, pairs] = await Promise.all([
    FinancialAccount.find({ ownerId }).sort({ _id: 1 }).select('_id').lean(),
    IntakeRecord.find({ ownerId, archived: { $ne: true } }).select('values.purchaseDate values.amount extra.決済方法').lean<FitOrder[]>(),
    Pairs.find({ ownerId }).select('label cardAccountId').lean()
  ])
  const ids = cards.map(c => String(c._id))
  const batches = await cardImports(ownerId, ids)
  return pairingCounts(orders, ids, batches, new Map(pairs.map(p => [p.label, String(p.cardAccountId)])))
}

function cardImports(ownerId: string, cardIds: string[]) {
  return FinanceImport.find({ ownerId, accountId: { $in: cardIds } })
    .sort({ createdAt: -1, _id: -1 }).select('accountId provider hash period sourceStatus sourceReferences rows').lean<ListCardImport[]>()
}

export async function setCustomerListPair(ownerId: string, label: string, cardAccountId: string, apply: boolean) {
  await requireListAccount(ownerId)
  if (!/^[a-f\d]{24}$/i.test(cardAccountId) || !await FinancialAccount.exists({ ownerId, _id: cardAccountId })) {
    throw new CustomerListError('Card account not found', 404)
  }
  if (apply) {
    await Pairs.init()
    await Pairs.updateOne({ ownerId, label }, { $set: { cardAccountId } }, { upsert: true })
  }
}

type PublishedLoad = NonNullable<Awaited<ReturnType<typeof currentCustomerList>>>
type NameQuery = { column: string, foldedName: { $in: string[] } }
async function matchingRows(ownerId: string, load: PublishedLoad, names: NameQuery[]) {
  return names.length ? await Rows.find({ ownerId, loadId: load._id, $or: names })
    .select('column name foldedName sourceRow company status number invalidNumber -_id').lean<ListMatchRow[]>() : []
}

// The site rows (代引き) of every listed account's current list, read for the one store of
// known numbers. A host answers only when all of its rows agree and carry a company and
// a usable number. The list section of an order still reads the account's own list above.
export type KnownListAnswer = { company: string, number: string, loadIds: Types.ObjectId[], sourceRow: number, day: string }
export async function listKnownAnswers(hosts: string[]) {
  const answers = new Map<string, KnownListAnswer>()
  if (!hosts.length) return answers
  const owners = await IntakeLookupAccount.distinct('ownerId', { key: /^account:/ })
  const loads = owners.length ? await Loads.aggregate<{ _id: Types.ObjectId, loadId: Types.ObjectId, finishedAt: Date }>([
    { $match: { ownerId: { $in: owners }, finishedAt: { $type: 'date' } } },
    { $sort: { ownerId: 1, finishedAt: -1, _id: -1 } },
    { $group: { _id: '$ownerId', loadId: { $first: '$_id' }, finishedAt: { $first: '$finishedAt' } } }
  ]) : []
  if (!loads.length) return answers
  const rows = await Rows.find({ $or: loads.map(load => ({ ownerId: load._id, loadId: load.loadId, column: '代引き', foldedName: { $in: hosts } })) })
    .select('loadId column name foldedName sourceRow company status number invalidNumber -_id').lean<(ListMatchRow & { loadId: Types.ObjectId })[]>()
  const index = indexCustomerListRows(rows)
  const finished = new Map(loads.map(load => [String(load.loadId), load.finishedAt]))
  for (const host of hosts) {
    const match = exactListMatch(index, ['代引き'], host)
    if (match.state !== 'matched' || !match.row.company || ['無', '対象外'].includes(match.row.status)) continue
    const number = usableListNumber(match.row)
    if (!number) continue
    const agreeing = rows.filter(row => row.foldedName === host)
    const loadIds = [...new Map(agreeing.map(row => [String(row.loadId), row.loadId])).values()]
    const newest = Math.max(...loadIds.map(id => +finished.get(String(id))!))
    answers.set(host, { company: match.row.company, number, loadIds, sourceRow: match.row.sourceRow, day: loadDay(new Date(newest)) })
  }
  return answers
}

const registryHost = new URL(taxPageAddress('')).hostname
type LookupKey = (ownerId: string, type: 'number', host: string, identity: string) => string

type PaymentSnapshot = {
  kind: 'card' | 'bank', paymentKey: string, source?: { bankAccountId?: string }, description?: string,
  allocations: { status: string, target?: { kind: string, recordId?: string } }[]
}
function linkedPayments(ownerId: string, orderIds?: string[]) {
  const target = orderIds ? { 'target.kind': 'intake', 'target.recordId': { $in: orderIds } } : {}
  const fields = orderIds ? 'date amount' : 'paymentKey'
  return PaymentMatch.find({ ownerId, allocations: { $elemMatch: { status: 'linked', ...target } } })
    .select(fields + ' kind source.bankAccountId description allocations.status allocations.target.kind allocations.target.recordId')
    .sort({ _id: 1 }).lean<PaymentSnapshot[]>()
}

function linkedOrders(payment: PaymentSnapshot) {
  return payment.allocations.filter(a => a.status === 'linked' && a.target?.kind === 'intake').map(a => String(a.target?.recordId))
}

async function confirmedStatements(ownerId: string, orderIds: string[], payments: PaymentSnapshot[]) {
  const orders = new Set(orderIds)
  const bankIds = [...new Set(payments.filter(p => p.kind === 'bank').map(p => p.source?.bankAccountId).filter(Boolean))]
  const banks = bankIds.length ? await BankAccount.find({ ownerId, _id: { $in: bankIds } })
    .select('connection.provider').lean<{ _id: unknown, connection?: { provider?: string } }[]>() : []
  const providers = new Map(banks.map(b => [String(b._id), b.connection?.provider]))
  const byOrder = new Map<string, ListStatement[]>()
  for (const p of payments) {
    if (!p.description?.trim()) continue
    const provider = providers.get(String(p.source?.bankAccountId))
    const columns: ListColumn[] = p.kind === 'card' ? ['カード'] : provider === 'rakuten' ? ['楽天銀行'] :
      provider === 'paypay' ? ['PAYPAY銀行'] : !provider && providers.has(String(p.source?.bankAccountId)) ? ['楽天銀行', 'PAYPAY銀行'] : []
    const linked = new Set(linkedOrders(p))
    for (const id of linked) if (orders.has(id)) {
      const group = byOrder.get(id) || []
      group.push({ name: p.description, columns })
      byOrder.set(id, group)
    }
  }
  return byOrder
}

function nameQueries(stores: string[], hosts: string[], statements: Iterable<ListStatement[]>) {
  const names = new Map<ListColumn, Set<string>>()
  function add(column: ListColumn, name: string) {
    if (!name) return
    const bucket = names.get(column) || new Set<string>()
    bucket.add(name)
    names.set(column, bucket)
  }
  for (const store of stores) add('カード', normalizeMerchant(store))
  for (const host of hosts) add('代引き', host)
  for (const group of statements) for (const statement of group) {
    for (const name of statementNames(statement.name)) for (const column of statement.columns) add(column, name)
  }
  return Array.from(names, ([column, bucket]) => ({ column, foldedName: { $in: [...bucket] } }))
}

export async function addOrderCustomerLists<T extends { website: OrderPartyBlock, sellers: OrderPartyBlock[] }>(
  ownerId: string, records: any[], blocks: T[], lookupKey: LookupKey,
  partyContext: (record: any, address: string, seller: OrderPartyBlock & { lookupKey?: string }) => StandingContext) {
  let load = await currentCustomerList(ownerId)
  if (!load || !records.length) return blocks
  const ids = records.map(r => String(r.id ?? r._id))
  const [payments, pairRows] = await Promise.all([linkedPayments(ownerId, ids), Pairs.find({ ownerId }).select('label cardAccountId').lean()])
  const confirmed = await confirmedStatements(ownerId, ids, payments)
  const pairs = new Map(pairRows.map(p => [p.label, String(p.cardAccountId)]))
  const orders = records.map((record, i) => {
    const contexts = orderAddresses(record).map((address, j) => partyContext(record, address, blocks[i].sellers[j]))
    return { store: confirmed.has(ids[i]) ? '' : orderStoreName(record, contexts.map(c => c.business)), payments: confirmed.get(ids[i]),
      host: websiteHost(record.values?.merchantUrl), context: contexts[0] }
  })
  while (load) {
    const stored = load.fitGeneration ? await Fits.find({ ownerId, loadId: load._id, generation: load.fitGeneration, orderId: { $in: ids } })
      .select('-_id orderId state label cardAccountId paidUnder name').lean<(OrderFit & { orderId: Types.ObjectId, label: string })[]>() : []
    const fits = new Map(stored.map(f => [String(f.orderId), f]))
    const visible = records.map((record, i) => {
      const fit = fits.get(ids[i]), label = fit?.paidUnder ? fit.label : record.extra?.決済方法
      return !record.archived && fit && fit.cardAccountId === pairs.get(label) ? fit : undefined
    })
    const fitNames: ListStatement[] = visible.flatMap((fit, i) => fit?.state === 'one' && !orders[i].payments ?
      [{ name: fit.name, columns: ['カード'] }] : [])
    const names = nameQueries(orders.map(o => o.store), orders.map(o => o.host), [...confirmed.values(), fitNames])
    const rows = await matchingRows(ownerId, load, names)
    // A replacement may have published and cleaned up between the two reads.
    // Repeat against the new load so its rows and its displayed day agree.
    const newest = await currentCustomerList(ownerId)
    if (!load._id.equals(newest?._id) || load.fitGeneration !== newest?.fitGeneration) { load = newest; continue }
    const index = indexCustomerListRows(rows)
    const day = loadDay(load.finishedAt!)
    const lists = orders.map((order, i) => orderCustomerList(index, order.store, order.host, day, order.payments, visible[i],
      pairs.has(records[i].extra?.決済方法)))
    const numbers = new Set<string>()
    for (const list of lists) for (const line of list.lines) {
      const number = line.source === 'delivery' ? line.number : listPageNumber(line)
      if (number) numbers.add(number)
    }
    const keys = Array.from(numbers, number => lookupKey(ownerId, 'number', registryHost, number))
    const read = keys.length ? await IntakeLookup.find({ ownerId, type: 'number', key: { $in: keys } })
      .select('taxPage').lean() : []
    const pages = new Map(read.filter(row => row.taxPage).map(row => [row.taxPage.number, row.taxPage]))
    return blocks.map((block, i) => applyListStanding(block, lists[i], orders[i].context, records[i].values?.purchaseDate, pages))
  }
  return blocks
}

function orderChanges(owner: Types.ObjectId) {
  // The store-number scan also needs the classification of a previously seen
  // order. Return the latest site and auction stamps in the same round trip.
  const latest = (kind: string, where = {}) => [
    { $match: { ownerId: owner, ...where } }, { $sort: { updatedAt: -1 as const, _id: -1 as const } },
    { $limit: 1 }, { $project: { updatedAt: 1, revision: 1, kind: { $literal: kind } } }
  ]
  return IntakeRecord.aggregate<{ kind: string, _id: Types.ObjectId, updatedAt: Date }>([
    ...latest('order'), { $unionWith: { coll: IntakeLookup.collection.name, pipeline: latest('site', { type: 'website' }) } },
    { $unionWith: { coll: IntakeAuctionPage.collection.name, pipeline: latest('auction') } }
  ])
}

function pairedImportChanges(ownerId: Types.ObjectId) {
  return Pairs.aggregate<{ label: string, cardAccountId: Types.ObjectId, latest: unknown[] }>([
    { $match: { ownerId } }, { $sort: { label: 1 } },
    { $lookup: { from: FinanceImport.collection.name, localField: 'cardAccountId', foreignField: 'accountId', as: 'latest',
      pipeline: [{ $match: { ownerId } }, { $sort: { updatedAt: -1, _id: -1 } },
        { $limit: 1 }, { $project: { updatedAt: 1 } }] } },
    { $project: { _id: 0, label: 1, cardAccountId: 1, latest: 1 } }
  ])
}

export async function runCustomerListPass(ownerId: string, lookupKey: LookupKey) {
  const load = await currentCustomerList(ownerId)
  if (!load) return
  const owner = new Types.ObjectId(ownerId)
  const [changes, lastPayment, pairedImports] = await Promise.all([
    orderChanges(owner),
    PaymentMatch.findOne({ ownerId, 'allocations.0': { $exists: true } }).sort({ updatedAt: -1, _id: -1 }).select('updatedAt revision').lean(),
    pairedImportChanges(owner)
  ])
  const fitStamp = digest(JSON.stringify([load._id, changes.find(c => c.kind === 'order'), lastPayment, pairedImports]))
  const stamp = digest(JSON.stringify([fitStamp, changes.filter(c => c.kind !== 'order')]))
  if (load.numberScan === stamp) return
  const pairs = new Map(pairedImports.map(p => [p.label, String(p.cardAccountId)]))
  const compareFits = fitStamp !== load.fitScan
  const [records, payments, batches] = await Promise.all([
    IntakeRecord.find({ ownerId }).select('archived values.merchant values.merchantUrl values.purchaseDate values.amount values.orderId extra.決済方法 extra.まとめ払い先 extra.ファイルの種類 extra.出品者区分 extra.商品URL（全件）')
      .lean<(Parameters<typeof orderAddresses>[0] & FitOrder & { _id: Types.ObjectId })[]>(),
    linkedPayments(ownerId),
    compareFits && pairs.size ? cardImports(ownerId, [...new Set(pairs.values())]) : []
  ])
  const confirmed = await confirmedStatements(ownerId, records.map(r => String(r._id)), payments)
  const fits = compareFits ? chooseOrderFits(records, pairs, batches, new Set(payments.flatMap(linkedOrders)),
    new Set(payments.map(p => p.paymentKey))) : undefined
  const fitted = fits ? new Set([...fits].filter(([, f]) => f.state === 'one').map(([id]) => id)) :
    new Set((await Fits.find({ ownerId, loadId: load._id, generation: load.fitGeneration, state: 'one' }).select('orderId').lean()).map(f => String(f.orderId)))
  const addresses = records.map(record => orderAddresses(record))
  const hosts = new Set<string>(), auctions = new Set<string>()
  for (const links of addresses) for (const link of links) {
    const host = websiteHost(link), id = auctionId(link)
    if (host) hosts.add(host)
    if (id) auctions.add(id)
  }
  const [sites, pages] = await Promise.all([
    hosts.size ? IntakeLookup.find({ ownerId, type: 'website', host: { $in: [...hosts] } }).select('host state kind shown.state correction.kind')
      .lean<(DisplayRow & { host: string })[]>() : [],
    auctions.size ? IntakeAuctionPage.find({ ownerId, auctionId: { $in: [...auctions] } }).select('auctionId state')
      .lean<{ auctionId: string, state: string }[]>() : []
  ])
  const byHost = new Map(sites.map(site => [site.host, site] as const))
  const byAuction = new Map(pages.map(page => [page.auctionId, page] as const))
  const names = new Set<string>()
  const deliveryHosts = new Set<string>()
  records.forEach((record, i) => {
    const host = websiteHost(record.values?.merchantUrl)
    if (host) deliveryHosts.add(host)
    if (confirmed.has(String(record._id)) || fitted.has(String(record._id))) return
    const kinds = addresses[i].map(link => sellerBusinessKind(record, link, byHost.get(websiteHost(link)), byAuction.get(auctionId(link))))
    const name = normalizeMerchant(orderStoreName(record, kinds))
    if (name) names.add(name)
  })
  const index = indexCustomerListRows(await matchingRows(ownerId, load, nameQueries([...names], [...deliveryHosts], confirmed.values())))
  const numbers = new Set<string>()
  function collect(columns: ListColumn[], name: string) {
    const match = exactListMatch(index, columns, name)
    const number = match.state === 'matched' && usableListNumber(match.row)
    if (number) numbers.add(number)
  }
  for (const name of names) collect(['カード'], name)
  for (const host of deliveryHosts) collect(['代引き'], host)
  for (const group of confirmed.values()) for (const statement of group) collect(statement.columns, statement.name)
  const now = new Date()
  if (numbers.size) await IntakeLookup.bulkWrite(Array.from(numbers, number => ({ updateOne: {
    filter: { ownerId, key: lookupKey(ownerId, 'number', registryHost, number) },
    update: { $setOnInsert: { type: 'number', host: registryHost, merchant: number, shown: { number },
      state: 'ready', repeat: false, revision: 0, newestOrderAt: now, createdAt: now, updatedAt: now } },
    upsert: true, timestamps: false
  } })))
  const checkpoint = { ownerId, _id: load._id, numberScan: load.numberScan ?? null }
  if (!fits) {
    await Loads.updateOne(checkpoint, { $set: { numberScan: stamp } })
    return
  }
  // Publish a whole comparison. Readers keep the last complete generation if
  // an insertion fails or two server processes compare different snapshots.
  const generation = randomUUID(), scope = { ownerId, loadId: load._id }
  const labels = new Map(records.map(r => [String(r._id), r.extra?.決済方法]))
  const entries = Array.from(fits, ([orderId, fit]) => ({ ...scope, generation, orderId, ...fit, label: labels.get(fit.payingOrderId || orderId) }))
  try {
    for (let start = 0; start < entries.length; start += 1000) await Fits.insertMany(entries.slice(start, start + 1000))
  } catch (error) {
    await Fits.deleteMany({ ...scope, generation })
    throw error
  }
  const publish = await Loads.updateOne(checkpoint, { $set: { numberScan: stamp, fitScan: fitStamp, fitGeneration: generation } })
  if (!publish.modifiedCount) await Fits.deleteMany({ ...scope, generation })
  else if (load.fitGeneration) await Fits.deleteMany({ ...scope, generation: load.fitGeneration })
}

async function lockReader() {
  // The web server and operator command are separate processes on the same host.
  // A Windows named pipe or Linux abstract socket releases its name even on process death.
  const name = 'ohmyfinance-customer-list-reader'
  const endpoint = process.platform === 'win32' ? '\\\\.\\pipe\\' + name :
    process.platform === 'linux' ? '\0' + name : path.join(tmpdir(), name + '.sock')
  const server = createServer(socket => socket.destroy())
  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => reject(error.code === 'EADDRINUSE'
      ? new CustomerListError('Another customer list load is in progress', 409) : error))
    server.listen(endpoint, resolve)
  })
  return () => new Promise<void>(resolve => server.close(() => resolve()))
}

function readFirstSheet(bytes: Buffer, filename: string, singleSheet: boolean) {
  let book: XLSX.WorkBook
  const options: XLSX.ParsingOptions = { sheets: 0, sheetRows: 50002, raw: true, cellFormula: false, cellHTML: false, cellText: false }
  try {
    if (/\.xlsx$/i.test(filename) && bytes.readUInt16BE(0) === 0x504b) {
      if (singleSheet) {
        const names = XLSX.read(bytes, { type: 'buffer', bookSheets: true }).SheetNames
        if (names.length !== 1) throw new CustomerListError('Customer list must have exactly one sheet')
      }
      book = XLSX.read(bytes, { ...options, type: 'buffer' })
    } else if (/\.csv$/i.test(filename)) {
      let csv: string
      try { csv = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
      catch { csv = new TextDecoder('shift_jis', { fatal: true }).decode(bytes) }
      // Select the delimited-text reader explicitly on upload. A CSV filename
      // must not make SheetJS auto-detect and open a different workbook format.
      book = XLSX.read(singleSheet ? 'sep=,\n' + csv : csv, { ...options, type: 'string' })
    } else throw Error()
  } catch (error) {
    if (error instanceof CustomerListError) throw error
    throw new CustomerListError('Cannot read customer list as CSV or xlsx', 415)
  }
  return readCustomerListSheet(book.Sheets[book.SheetNames[0]])
}

export async function loadCustomerList(input: LoadInput) {
  const { ownerId, filename, source, apply, smaller } = input
  await requireListAccount(ownerId)
  const bytes = input.source === 'route' ? await input.bytes() : input.bytes
  if (bytes.length > CUSTOMER_LIST_MAX_BYTES) throw new CustomerListError('Customer list exceeds 10 MB', 413)
  const release = await lockReader()
  try {
    const { rows, counts } = readFirstSheet(bytes, filename, source === 'route')
    const previous = await currentCustomerList(ownerId)
    const previousKept = previous?.counts.kept ?? 0
    const tooSmall = counts.kept * 2 < previousKept
    const summary = { counts, previousKept, tooSmall }
    if (!apply) return summary
    if (tooSmall && !smaller) throw new CustomerListError('Customer list has fewer than half the previous rows: ' + counts.kept + ' / ' + previousKept, 409)

    const load = await Loads.create({ ownerId, source, filename: path.basename(filename), size: bytes.length, hash: digest(bytes), counts })
    for (let start = 0; start < rows.length; start += 1000) {
      await Rows.insertMany(rows.slice(start, start + 1000).map(row => ({ ...row, ownerId, loadId: load._id })))
    }
    // A same-millisecond load on another process can have a smaller ObjectId.
    const finishedAt = new Date(Math.max(Date.now(), (previous?.finishedAt?.getTime() ?? 0) + 1))
    const published = await Loads.updateOne({ ownerId, _id: load._id }, { $set: { finishedAt } })
    if (!published.matchedCount) throw new CustomerListError('Another customer list load replaced this load', 409)
    await Loads.deleteMany({ ownerId, finishedAt: { $exists: false } })
    // Another host can publish while this writer is cleaning up. Snapshot candidate
    // IDs first, then protect unfinished loads and every publication newer than ours.
    const other = { ownerId, loadId: { $ne: load._id } }
    const [rowLoads, fitLoads] = await Promise.all([Rows.distinct('loadId', other), Fits.distinct('loadId', other)])
    const keep = await Loads.distinct('_id', { ownerId, $or: [
      { finishedAt: { $exists: false } }, { finishedAt: { $gt: finishedAt } }, { finishedAt, _id: { $gt: load._id } }
    ] })
    const protectedIds = new Set(keep.map(String))
    const obsolete = [...rowLoads, ...fitLoads].filter(id => !protectedIds.has(String(id)))
    if (obsolete.length) {
      const retired = { ownerId, loadId: { $in: obsolete } }
      await Rows.deleteMany(retired)
      await Fits.deleteMany(retired)
    }
    return summary
  } finally { await release() }
}

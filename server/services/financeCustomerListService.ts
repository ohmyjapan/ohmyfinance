import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as XLSX from 'xlsx'
import { digest } from '../../shared/amex.mjs'
import { CustomerListError, applyListStanding, exactListMatch, indexCustomerListRows, orderCustomerList, orderStoreName,
  readCustomerListSheet, usableListNumber, type ListMatchRow, type StandingContext } from '../../shared/finance-customer-list.mjs'
import { normalizeMerchant } from '../../shared/finance-draft.mjs'
import { auctionId, orderAddresses, sellerBusinessKind, taxPageAddress, websiteHost, type DisplayRow, type OrderPartyBlock } from '../../shared/finance-intake-sellers.mjs'
import { CustomerListLoad as Loads, CustomerListRow as Rows } from '../models/FinanceCustomerList'
import { IntakeAuctionPage, IntakeLookup, IntakeLookupAccount } from '../models/FinanceIntakeLookup'
import { IntakeRecord } from '../models/FinanceIntake'

export const CUSTOMER_LIST_MAX_BYTES = 10 * 1024 * 1024
type LoadInput = { ownerId: string, bytes: Buffer, filename: string, source: 'command', apply: boolean, smaller?: boolean }

export async function requireListAccount(ownerId: string) {
  if (!await IntakeLookupAccount.exists({ ownerId, key: 'account:' + ownerId })) {
    throw new CustomerListError('Account not found', 404)
  }
}

export function currentCustomerList(ownerId: string) {
  return Loads.findOne({ ownerId, finishedAt: { $type: 'date' } }).sort({ finishedAt: -1, _id: -1 }).lean().exec()
}

type PublishedLoad = NonNullable<Awaited<ReturnType<typeof currentCustomerList>>>
type NameQuery = { column: string, foldedName: { $in: string[] } }
async function matchingRows(ownerId: string, load: PublishedLoad, names: NameQuery[]) {
  return names.length ? await Rows.find({ ownerId, loadId: load._id, $or: names })
    .select('column name foldedName sourceRow company status number invalidNumber -_id').lean<ListMatchRow[]>() : []
}

const registryHost = new URL(taxPageAddress('')).hostname
type LookupKey = (ownerId: string, type: 'number', host: string, identity: string) => string

export async function addOrderCustomerLists<T extends { website: OrderPartyBlock, sellers: OrderPartyBlock[] }>(
  ownerId: string, records: any[], blocks: T[], lookupKey: LookupKey,
  partyContext: (record: any, address: string, seller: OrderPartyBlock & { lookupKey?: string }) => StandingContext) {
  let load = await currentCustomerList(ownerId)
  if (!load || !records.length) return blocks
  const orders = records.map((record, i) => {
    const contexts = orderAddresses(record).map((address, j) => partyContext(record, address, blocks[i].sellers[j]))
    return { store: orderStoreName(record, contexts.map(c => c.business)),
      host: websiteHost(record.values?.merchantUrl), context: contexts[0] }
  })
  const stores = [...new Set(orders.map(o => normalizeMerchant(o.store)).filter(Boolean))]
  const hosts = [...new Set(orders.map(o => o.host).filter(Boolean))]
  const names = []
  if (stores.length) names.push({ column: 'カード', foldedName: { $in: stores } })
  if (hosts.length) names.push({ column: '代引き', foldedName: { $in: hosts } })

  while (load) {
    const rows = await matchingRows(ownerId, load, names)
    // A replacement may have published and cleaned up between the two reads.
    // Repeat against the new load so its rows and its displayed day agree.
    const newest = await currentCustomerList(ownerId)
    if (!load._id.equals(newest?._id)) { load = newest; continue }
    const index = indexCustomerListRows(rows)
    const day = new Date(load.finishedAt!.getTime() + 9 * 3600000).toISOString().slice(0, 10)
    const lists = orders.map(order => orderCustomerList(index, order.store, order.host, day))
    const numbers = new Set(lists.flatMap(list => list.lines.map(line => line.number).filter((n): n is string => !!n)))
    const keys = Array.from(numbers, number => lookupKey(ownerId, 'number', registryHost, number))
    const read = keys.length ? await IntakeLookup.find({ ownerId, type: 'number', key: { $in: keys } })
      .select('taxPage').lean() : []
    const pages = new Map(read.filter(row => row.taxPage).map(row => [row.taxPage.number, row.taxPage]))
    return blocks.map((block, i) => applyListStanding(block, lists[i], orders[i].context, records[i].values?.purchaseDate, pages))
  }
  return blocks
}

// A site's classification or an auction's store flag can arrive after the
// order. Checkpoint this first form of the pass on the published list itself.
export async function runCustomerListPass(ownerId: string, lookupKey: LookupKey) {
  const load = await currentCustomerList(ownerId)
  if (!load) return
  const [lastOrder, lastSite, lastPage] = await Promise.all([
    IntakeRecord.findOne({ ownerId }).sort({ updatedAt: -1, _id: -1 }).select('updatedAt').lean(),
    IntakeLookup.findOne({ ownerId, type: 'website' }).sort({ updatedAt: -1, _id: -1 }).select('updatedAt').lean(),
    IntakeAuctionPage.findOne({ ownerId }).sort({ updatedAt: -1, _id: -1 }).select('updatedAt').lean()
  ])
  const stamp = JSON.stringify([lastOrder, lastSite, lastPage])
  if (load.numberScan === stamp) return
  const records = await IntakeRecord.find({ ownerId })
    .select('values.merchant values.merchantUrl extra.ファイルの種類 extra.出品者区分 extra.商品URL（全件）')
    .lean<Parameters<typeof orderAddresses>[0][]>()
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
  records.forEach((record, i) => {
    const kinds = addresses[i].map(link => sellerBusinessKind(record, link, byHost.get(websiteHost(link)), byAuction.get(auctionId(link))))
    const name = normalizeMerchant(orderStoreName(record, kinds))
    if (name) names.add(name)
  })
  const index = indexCustomerListRows(await matchingRows(ownerId, load, names.size ? [{ column: 'カード', foldedName: { $in: [...names] } }] : []))
  const numbers = new Set<string>()
  for (const name of names) {
    const match = exactListMatch(index, ['カード'], name)
    const number = match.state === 'matched' && usableListNumber(match.row)
    if (number) numbers.add(number)
  }
  const now = new Date()
  if (numbers.size) await IntakeLookup.bulkWrite(Array.from(numbers, number => ({ updateOne: {
    filter: { ownerId, key: lookupKey(ownerId, 'number', registryHost, number) },
    update: { $setOnInsert: { type: 'number', host: registryHost, merchant: number, shown: { number },
      state: 'ready', repeat: false, revision: 0, newestOrderAt: now, createdAt: now, updatedAt: now } },
    upsert: true, timestamps: false
  } })))
  await Loads.updateOne({ ownerId, _id: load._id, numberScan: load.numberScan ?? null }, { $set: { numberScan: stamp } })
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

function readFirstSheet(bytes: Buffer, filename: string) {
  let book: XLSX.WorkBook
  const options: XLSX.ParsingOptions = { sheets: 0, sheetRows: 50002, raw: true, cellFormula: false, cellHTML: false, cellText: false }
  try {
    if (/\.xlsx$/i.test(filename) && bytes.readUInt16BE(0) === 0x504b) {
      book = XLSX.read(bytes, { ...options, type: 'buffer' })
    } else if (/\.csv$/i.test(filename)) {
      let csv: string
      try { csv = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
      catch { csv = new TextDecoder('shift_jis', { fatal: true }).decode(bytes) }
      book = XLSX.read(csv, { ...options, type: 'string' })
    } else throw Error()
  } catch { throw new CustomerListError('Cannot read customer list as CSV or xlsx', 415) }
  return readCustomerListSheet(book.Sheets[book.SheetNames[0]])
}

export async function loadCustomerList({ ownerId, bytes, filename, source, apply, smaller }: LoadInput) {
  await requireListAccount(ownerId)
  if (bytes.length > CUSTOMER_LIST_MAX_BYTES) throw new CustomerListError('Customer list exceeds 10 MB', 413)
  const release = await lockReader()
  try {
    const { rows, counts } = readFirstSheet(bytes, filename)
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
    await Loads.updateOne({ ownerId, _id: load._id }, { $set: { finishedAt } })
    await Rows.deleteMany({ ownerId, loadId: { $ne: load._id } })
    await Loads.deleteMany({ ownerId, finishedAt: { $exists: false } })
    return summary
  } finally { await release() }
}

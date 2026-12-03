import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as XLSX from 'xlsx'
import { digest } from '../../shared/amex.mjs'
import { CustomerListError, readCustomerListSheet } from '../../shared/finance-customer-list.mjs'
import { CustomerListLoad as Loads, CustomerListRow as Rows } from '../models/FinanceCustomerList'
import { IntakeLookupAccount } from '../models/FinanceIntakeLookup'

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

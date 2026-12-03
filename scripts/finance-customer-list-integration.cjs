'use strict'
// node scripts/finance-customer-list-integration.cjs. Only this process's temporary MongoDB.
const assert = require('node:assert/strict')
const { existsSync } = require('node:fs')
const path = require('node:path')
const mongoose = require('mongoose')
const { MongoMemoryServer } = require('mongodb-memory-server')
const XLSX = require('xlsx')
require('tsx/cjs')

const headers = ['カード', 'T番号7', '会社名', 'T番号', '代引き', 'PAYPAY銀行', '楽天銀行', 'T番号4']
const row = n => ['Invented entry ' + n, '無', 'Invented company ' + n, '無', '', '', '', 'ignored']
function workbook(cells) {
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(cells), 'Invented')
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })
}
async function checkHeaders(ownerId) {
  const marker = 'EXTRA-COLUMN-INVENTED-DATA'
  const file = path.resolve(__dirname, '../shared/finance-customer-list.mjs')
  const { pathToFileURL } = require('node:url')
  assert.ok(existsSync(file), 'list:3 no reader to refuse a missing header or ignore extra cells')
  const { readCustomerListSheet } = await import(pathToFileURL(file))
  const wrong = [['違う', ...headers.slice(1)], [marker, ...row(1).slice(1)]]
  const missing = err => err.message.includes('カード') && !err.message.includes(marker) && !err.message.includes('違う')
  assert.throws(() => readCustomerListSheet(XLSX.utils.aoa_to_sheet(wrong)), missing)
  const extra = [[...headers, 'Ignored extra'], [...row(1), marker]]
  const sheet = XLSX.utils.aoa_to_sheet(extra)
  for (const address of ['H2', 'I2']) {
    Object.defineProperty(sheet, address, { get() { throw Error('unexpected read of an extra column') } })
  }
  const parsed = readCustomerListSheet(sheet)
  assert.equal(parsed.rows[0].status, '無', 'read the first status by its header')
  assert.equal(parsed.rows[0].company, 'Invented company 1')
  console.log('PASS list:3 reader refused missing headers and skipped both extra cells')

  const { loadCustomerList, currentCustomerList } = require('../server/services/financeCustomerListService')
  const load = cells => loadCustomerList({ ownerId, bytes: workbook(cells), filename: 'invented.xlsx', source: 'command', apply: true })
  await load(extra)
  const before = await currentCustomerList(ownerId)
  assert.ok(before?.finishedAt)
  await assert.rejects(load(wrong), missing)
  assert.equal(String((await currentCustomerList(ownerId))._id), String(before._id))
  const db = mongoose.connection.db
  for (const { name } of await db.listCollections().toArray()) {
    assert.ok(!JSON.stringify(await db.collection(name).find({}).toArray()).includes(marker), 'extra text persisted in ' + name)
  }
}

async function main() {
  const mongo = await MongoMemoryServer.create({ instance: { ip: '127.0.0.1', dbName: 'customer_list_checks' } })
  try {
    await mongoose.connect(mongo.getUri())
    const ownerId = new mongoose.Types.ObjectId().toString()
    const { IntakeLookupAccount } = require('../server/models/FinanceIntakeLookup')
    await IntakeLookupAccount.create({ ownerId, key: 'account:' + ownerId })
    await checkHeaders(ownerId)
    console.log('PASS list:3')
  } finally {
    await mongoose.disconnect()
    await mongo.stop()
  }
}
main().catch(err => { console.error(err); process.exitCode = 1 })

'use strict'
// node scripts/finance-customer-list-integration.cjs. Only this process's temporary MongoDB.
const assert = require('node:assert/strict')
const { existsSync } = require('node:fs')
const fs = require('node:fs/promises')
const os = require('node:os')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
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
const serviceFile = path.resolve(__dirname, '../server/services/financeCustomerListService.ts')
function service(check) {
  assert.ok(existsSync(serviceFile), 'list:' + check + ' no replacement service keeps a finished list in force')
  return require(serviceFile)
}
function loadEntries(ownerId, entries) {
  return service(4).loadCustomerList({ ownerId, bytes: workbook([headers, ...entries.map(row)]),
    filename: 'invented.xlsx', source: 'command', apply: true })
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

  const { loadCustomerList, currentCustomerList } = service(3)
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

async function checkReplace(ownerId) {
  const { currentCustomerList } = service(4)
  const { CustomerListRow: Rows, CustomerListLoad: Loads } = require('../server/models/FinanceCustomerList')
  const lookup = async name => {
    const load = await currentCustomerList(ownerId)
    return Rows.findOne({ ownerId, loadId: load._id, column: 'カード', foldedName: name.toLowerCase() }).lean()
  }
  await loadEntries(ownerId, [10, 11])
  const original = await currentCustomerList(ownerId)
  assert.equal((await lookup('Invented entry 11')).company, 'Invented company 11')

  // Simulate an interrupted process, then pause the next writer after its first real batch.
  const abandoned = await Loads.create({ ownerId, source: 'command', filename: 'abandoned.xlsx',
    hash: original.hash, size: original.size, counts: original.counts })
  await Rows.collection.insertOne({ ownerId: original.ownerId, loadId: abandoned._id, foldedName: 'abandoned' })
  const inserted = Promise.withResolvers(), finish = Promise.withResolvers(), batches = []
  const insert = Rows.insertMany
  Rows.insertMany = async function(documents, ...args) {
    const result = await insert.call(this, documents, ...args)
    batches.push(documents.length)
    inserted.resolve()
    await finish.promise
    return result
  }
  const load = loadEntries(ownerId, Array.from({ length: 1002 }, (_, i) => 100 + i))
  try {
    await Promise.race([inserted.promise, load.then(() => assert.fail('no separate row insertion before finish'))])
    assert.equal(String((await currentCustomerList(ownerId))._id), String(original._id))
    assert.equal((await lookup('Invented entry 11')).company, 'Invented company 11')
    assert.equal(await lookup('Invented entry 100'), null)
    await assert.rejects(loadEntries(ownerId, [12]), /in progress/i, 'concurrent load must retry')
  } finally {
    finish.resolve()
    try { await load } finally { Rows.insertMany = insert }
  }
  assert.deepEqual(batches, [1000, 2])
  assert.equal(await lookup('Invented entry 11'), null)
  assert.equal((await lookup('Invented entry 100')).company, 'Invented company 100')
  assert.equal(await Rows.countDocuments({ ownerId, loadId: { $in: [original._id, abandoned._id] } }), 0)
  assert.equal(await Loads.countDocuments({ ownerId, finishedAt: { $type: 'date' } }), 2)
}

async function runCommand(uri, args) {
  const cli = require.resolve('tsx/cli')
  return promisify(execFile)(process.execPath, [cli, path.resolve(__dirname, 'manage-customer-list.ts'), ...args], {
    env: { ...process.env, MONGO_URI: uri }, windowsHide: true, timeout: 30000
  })
}

async function checkShortLoad(ownerId, uri) {
  const { currentCustomerList } = service(5)
  await loadEntries(ownerId, [1, 2, 3, 4])
  const original = await currentCustomerList(ownerId)
  await assert.rejects(loadEntries(ownerId, [1]), /fewer than half/, 'list:5 short load accepted')
  assert.equal(String((await currentCustomerList(ownerId))._id), String(original._id))
  // Exactly half is allowed.
  await loadEntries(ownerId, [1, 2])
  await loadEntries(ownerId, [1, 2, 3, 4])
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'customer-list-cli-'))
  try {
    const file = path.join(dir, 'invented.csv')
    const csv = '\uFEFF' + XLSX.utils.sheet_to_csv(XLSX.utils.aoa_to_sheet([headers, row(19)]))
    await fs.writeFile(file, csv)
    const args = ['load', ownerId, file]
    const preview = await runCommand(uri, args)
    assert.match(preview.stdout, /DRY RUN/)
    assert.doesNotMatch(preview.stdout, /Invented entry|Invented company/i)
    assert.equal((await currentCustomerList(ownerId)).counts.kept, 4)
    const applied = await runCommand(uri, [...args, '--smaller', '--apply'])
    assert.match(applied.stdout, /APPLY/)
    const load = await currentCustomerList(ownerId)
    assert.deepEqual([load.counts.kept, load.source, load.filename, load.size], [1, 'command', 'invented.csv', Buffer.byteLength(csv)])
    assert.equal(load.hash, require('node:crypto').createHash('sha256').update(csv).digest('hex'))
    const shown = await runCommand(uri, ['show', ownerId])
    assert.match(shown.stdout, /"kept"\s*:\s*1/)
    assert.doesNotMatch(shown.stdout, /Invented entry|Invented company/i)
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
}

// Read the literals out of the unchanged fixture source. Each defect keeps its own
// target (compiled chunks or shared seller module), including the regex anchors.
async function checkAnchors() {
  const ts = require('typescript')
  const root = path.resolve(__dirname, '..')
  const built = path.join(root, '.output/server/chunks')
  const chunks = []
  for (const name of await fs.readdir(built, { recursive: true })) {
    if (name.endsWith('.mjs')) chunks.push(await fs.readFile(path.join(built, name), 'utf8'))
  }
  assert.ok(chunks.length, 'build the app before the anchor check')
  const shared = [await fs.readFile(path.join(root, 'shared/finance-intake-sellers.mjs'), 'utf8')]
  for (const [fixture, expected] of [['omf-intake-lookups', 50], ['omf-navi-intake', 3]]) {
    const source = await fs.readFile(path.join(root, 'scripts/zoomer-fixtures', fixture + '.mjs'), 'utf8')
    const tree = ts.createSourceFile('fixture.mjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
    let checked = 0
    function once(label, literal, files) {
      let anchor = literal.text
      if (ts.isRegularExpressionLiteral(literal)) {
        const end = anchor.lastIndexOf('/')
        anchor = new RegExp(anchor.slice(1, end), anchor.slice(end + 1))
      } else assert.ok(ts.isStringLiteral(literal), 'unknown anchor expression for ' + label)
      const count = files.reduce((n, text) => n + (typeof anchor === 'string'
        ? text.split(anchor).length - 1 : (text.match(anchor) || []).length), 0)
      assert.equal(count, 1, fixture + ' / ' + label + ' / ' + String(anchor) + ' occurs ' + count + ' times')
      checked++
    }
    function walk(node) {
      if (ts.isObjectLiteralExpression(node)) {
        const property = key => node.properties.find(p => p.name?.text === key)?.initializer
        if (property('anchor')) once(property('name').text, property('anchor'), chunks)
      }
      if (ts.isForOfStatement(node) && ts.isArrayLiteralExpression(node.expression)) {
        const binding = node.initializer.declarations?.[0]?.name
        const names = binding?.elements?.map(e => e.name?.text) || []
        if (names.includes('anchor')) {
          for (const tuple of node.expression.elements) {
            once(tuple.elements[names.indexOf('name')].text, tuple.elements[names.indexOf('anchor')],
              fixture === 'omf-intake-lookups' ? shared : chunks)
          }
        }
      }
      ts.forEachChild(node, walk)
    }
    walk(tree)
    assert.equal(checked, expected, fixture + ' anchor inventory')
    console.log('PASS list:22 ' + fixture + ' all ' + checked + ' fixture anchors occur exactly once')
  }
}

async function main() {
  const mongo = await MongoMemoryServer.create({ instance: { ip: '127.0.0.1', dbName: 'customer_list_checks' } })
  try {
    await mongoose.connect(mongo.getUri())
    const { IntakeLookupAccount } = require('../server/models/FinanceIntakeLookup')
    const selected = process.env.OMF_CUSTOMER_LIST_CHECKS ? process.env.OMF_CUSTOMER_LIST_CHECKS.split(',') : null
    for (const [id, check] of [[3, checkHeaders], [4, checkReplace], [5, checkShortLoad], [22, checkAnchors]]) {
      if (selected && !selected.includes(String(id))) continue
      const ownerId = new mongoose.Types.ObjectId()
      await mongoose.connection.db.collection('users').insertOne({ _id: ownerId, email: 'test' + id + '@example.invalid' })
      await IntakeLookupAccount.create({ ownerId, key: 'account:' + ownerId })
      try {
        await check(ownerId.toString(), mongo.getUri())
        console.log('PASS list:' + id)
      } catch (err) {
        console.error('FAIL list:' + id, err)
        process.exitCode = 1
      }
    }
  } finally {
    await mongoose.disconnect()
    await mongo.stop()
  }
}
main().catch(err => { console.error(err); process.exitCode = 1 })

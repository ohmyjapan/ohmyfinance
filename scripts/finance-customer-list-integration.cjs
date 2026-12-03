'use strict'
// node scripts/finance-customer-list-integration.cjs. Only this process's temporary MongoDB.
const assert = require('node:assert/strict')
const { existsSync } = require('node:fs')
const fs = require('node:fs/promises')
const os = require('node:os')
const { execFile, spawn } = require('node:child_process')
const { once } = require('node:events')
const { createServer, Server } = require('node:net')
const { randomBytes, randomUUID, createHash } = require('node:crypto')
const { setTimeout: pause } = require('node:timers/promises')
const jwt = require('jsonwebtoken')
const { promisify } = require('node:util')
const path = require('node:path')
const mongoose = require('mongoose')
const { MongoMemoryServer } = require('mongodb-memory-server')
const XLSX = require('xlsx')
require('tsx/cjs')

const headers = ['カード', 'T番号7', '会社名', 'T番号', '代引き', 'PAYPAY銀行', '楽天銀行', 'T番号4']
const row = n => ['Invented entry ' + n, '無', 'Invented company ' + n, '無', '', '', '', 'ignored']
function workbook(cells, second) {
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(cells), 'Invented')
  if (second) {
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([[second.marker]]), 'Invented additional sheet')
    book.Workbook = { Sheets: [{ Hidden: 0 }, { Hidden: second.hidden }] }
  }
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

const collection = name => mongoose.connection.db.collection(name)
const oid = value => new mongoose.Types.ObjectId(value)
const fixedId = n => n.toString(16).padStart(24, '0')
async function listAccount(ownerId) {
  const email = ownerId + '@example.invalid'
  await collection('users').insertOne({ _id: oid(ownerId), email, name: 'Invented', isActive: true, isEmailVerified: true, sessionVersion: 0 })
  const { IntakeLookupAccount } = require('../server/models/FinanceIntakeLookup')
  await IntakeLookupAccount.create({ ownerId, key: 'account:' + ownerId })
}

// Use a fixed seed for test 19 so its four complete JSON answers can be compared
// with the answers recorded from the unchanged Build 2 order readers.
async function storeOrder(ownerId, id = String(oid()), entry = 11) {
  const when = new Date('2030-02-03T01:02:03.000Z')
  await collection('financeintakerecords').insertOne({ _id: oid(id), ownerId: oid(ownerId), key: 'invented-' + id,
    values: { merchant: 'Invented entry ' + entry, merchantUrl: 'https://jp.mercari.com/shops/product/invented',
      purchaseDate: '2030-02-02', purchaseState: 'purchased', amount: '31', description: 'Invented order' },
    extra: { '決済方法': 'Invented card' }, revision: 1, createdAt: when, updatedAt: when })
  return id
}

async function withApp(uri, work, passMs = 0, guard = '') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'customer-list-app-'))
  const secret = randomBytes(32).toString('hex')
  let server, closed
  try {
    const listener = createServer().listen(0, '127.0.0.1')
    await once(listener, 'listening')
    const port = listener.address().port
    await new Promise(resolve => listener.close(resolve))
    const origin = 'http://127.0.0.1:' + port
    const args = []
    if (guard === 'payment') {
      const hook = path.join(dir, 'forbid-payment-context.mjs')
      await fs.writeFile(hook, `import { registerHooks } from 'node:module'
import { writeFileSync } from 'node:fs'
registerHooks({ load(url, context, next) {
  const result = next(url, context)
  if (!url.endsWith('/financePaymentMatchService.mjs')) return result
  const anchor = 'async function context(ownerId, readScope) {'
  const source = String(result.source)
  if (source.split(anchor).length !== 2) throw Error('payment context fixture anchor')
  writeFileSync(${JSON.stringify(path.join(dir, 'guard-loaded'))}, '1')
  return { ...result, source: source.replace(anchor, anchor + 'throw Error("whole-account payment read");') }
} })`)
      args.push('--import', require('node:url').pathToFileURL(hook).href)
    }
    if (guard === 'worksheet') {
      const hook = path.join(dir, 'forbid-worksheet.mjs')
      await fs.writeFile(hook, `import { registerHooks } from 'node:module'
import { appendFileSync } from 'node:fs'
registerHooks({ load(url, context, next) {
  const result = next(url, context)
  if (!url.endsWith('/nitro.mjs')) return result
  const anchor = 'function parse_ws_xml(data, opts, idx, rels, wb, themes, styles) {'
  const source = String(result.source)
  if (source.split(anchor).length !== 2) throw Error('worksheet reader fixture anchor')
  const fail = 'appendFileSync(' + JSON.stringify(${JSON.stringify(path.join(dir, 'worksheet-read'))}) + ', "1"); throw Error("worksheet reader called");'
  return { ...result, source: "import { appendFileSync } from 'node:fs';\\n" + source.replace(anchor, anchor + fail) }
} })`)
      args.push('--import', require('node:url').pathToFileURL(hook).href)
    }
    let logs = ''
    const dataDir = path.join(dir, 'data')
    await fs.mkdir(dataDir)
    server = spawn(process.execPath, [...args, '.output/server/index.mjs'], {
      cwd: process.env.OMF_CUSTOMER_LIST_APP_ROOT || path.resolve(__dirname, '..'), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, MONGO_URI: uri, MONGODB_URI: uri, NUXT_MONGO_URI: uri, NODE_ENV: 'production',
        HOST: '127.0.0.1', PORT: String(port), NITRO_HOST: '127.0.0.1', NITRO_PORT: String(port), BASE_URL: origin,
        OMF_DATA_DIR: dataDir, JWT_SECRET: secret, OMF_INTAKE_SELLER_PASS_MS: String(passMs), OMF_SYNC_SCHEDULE_MS: '0',
        SLACK_BOT_TOKEN: '', SMTP_HOST: '', SMTP_USER: '', SMTP_PASS: '', OMF_GMAIL_CLIENT_ID: '', OMF_GMAIL_CLIENT_SECRET: '' }
    })
    for (const stream of [server.stdout, server.stderr]) stream.on('data', chunk => { logs += chunk.toString() })
    closed = once(server, 'close')
    let healthy = false
    for (let i = 0; i < 150 && server.exitCode === null; i++) {
      const data = await fetch(origin + '/api/health', { signal: AbortSignal.timeout(1000) }).then(r => r.json()).catch(() => null)
      if (data?.database?.connected) { assert.equal(data.database.name, mongoose.connection.name); healthy = true; break }
      await pause(100)
    }
    assert.ok(healthy, 'isolated built app is ready')
    const token = ownerId => jwt.sign({ userId: ownerId, email: ownerId + '@example.invalid', sv: 0 }, secret, { expiresIn: '1h' })
    const api = async (auth, route, body) => {
      const r = await fetch(origin + '/api/' + route, { method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: 'Bearer ' + auth, 'content-type': 'application/json' }, body: JSON.stringify(body) })
      assert.equal(r.status, 200, route + ' HTTP ' + r.status)
      return r.json()
    }
    return await work({ api, token, origin, dir, dataDir, logs: () => logs })
  } finally {
    if (server) { server.kill(); await closed }
    await fs.rm(dir, { recursive: true, force: true })
  }
}

async function naviReads(app, ownerId, recordId, search = '') {
  const call = (route, body) => app.api(app.token(ownerId), route, body)
  const card = await call('finance/accounts', { name: 'Invented card', primaryCard: '52431', cardIdentifiers: ['52431'],
    otpRecipient: 'invented@example.invalid', otpMailbox: 'mail@example.invalid' })
  const agent = await call('finance-chat/agents', { accountIds: [card.account._id], workspaceEnabled: true })
  const worker = (route, body) => app.api(agent.token, 'finance-chat/worker/' + route, body)
  await worker('heartbeat', {})
  const workspace = await call('finance-chat/workspace')
  await call('finance-chat/workspace', { requestId: randomUUID(), chatRevision: workspace.conversation?.revision || 0,
    text: 'この受付を確認してください', context: { page: 'intake', recordId } })
  const { job } = await worker('workspace-claim', {})
  const act = async (name, args, slot) => (await worker('workspace/' + job.id + '/actions', { lease: job.lease, name, args, slot })).result
  return { act, context: job.context.facts.intakeRecord, one: await act('get_intake_record', {}, 1),
    list: await act('list_intake_records', { search }, 2) }
}

async function profileListReads(request, namespace = /\.financecustomerlist/) {
  const db = mongoose.connection.db
  const queries = db.collection('system.profile')
  // MongoDB truncates large commands in the profile. The namespace and operation
  // still identify the original find, separately from the cursor's getMore calls.
  const filter = { op: 'query', ns: namespace }
  const since = (await db.command({ hello: 1 })).localTime
  await pause(2)
  await db.command({ profile: 1, filter })
  try {
    const answer = await request()
    const reads = await queries.find({ ...filter, ts: { $gt: since } }).sort({ $natural: 1 }).toArray()
    return { answer, reads: reads.map(r => ({ ...r.command, find: r.ns.split('.').at(-1) })) }
  } finally { await db.command({ profile: 0 }) }
}

async function checkAccount(ownerId, uri, app) {
  const second = String(oid())
  await listAccount(second)
  await loadEntries(ownerId, [11])
  await loadEntries(second, [88])
  const id = await storeOrder(second)
  const firstId = await storeOrder(ownerId)
  const card = oid(), secondCard = oid(), label = 'Invented card'
  const expense = { key: 'same-line', line: 2, kind: 'expense', amount: 31, purchaseDate: '2030-02-02', description: row(11)[0] }
  for (const [account, accountId] of [[ownerId, card], [second, secondCard]]) {
    await collection('financeimports').insertOne({ ownerId: oid(account), accountId, period: { start: '2030-02-01', end: '2030-03-20' },
      rows: [expense], hash: 'invented-scope', updatedAt: new Date() })
  }
  await collection('financecustomerlistpairs').insertOne({ ownerId: oid(ownerId), cardAccountId: card, label })
  const run = owner => service(18).runCustomerListPass(owner, require('../server/services/financeIntakeLookupService').intakeLookupKey)
  await run(ownerId)
  await run(second)
  assert.ok(await collection('financecustomerlistfits').findOne({ ownerId: oid(ownerId), orderId: oid(firstId), state: 'one' }))
  assert.equal(await collection('financecustomerlistfits').countDocuments({ ownerId: oid(second) }), 0)
  const { answer, reads } = await profileListReads(() => app.api(app.token(second), 'finance-intake/records/' + id + '/seller'))
  for (const r of reads) assert.equal(String(r.filter.ownerId), second, 'list:18 customer list read missing its account')
  for (const name of ['financecustomerlistrows', 'financecustomerlistpairs', 'financecustomerlistfits']) {
    assert.ok(reads.some(r => r.find === name), 'list:18 no scoped read for ' + name)
  }
  assert.ok(answer.customerList.text.includes('お客様の表にこの明細名はありません'))
  assert.ok(answer.customerList.text.includes(noCard))
  assert.ok(!JSON.stringify(answer).includes('Invented company 11'))
  await collection('financepayments').insertOne({ ownerId: oid(second), kind: 'card', paymentKey: 'card:' + secondCard + ':same-line',
    description: expense.description, allocations: [{ status: 'linked', target: { kind: 'intake', recordId: id } }] })
  const confirmed = await app.api(app.token(second), 'finance-intake/records/' + id + '/seller')
  assert.equal(confirmed.customerList.lines[0].source, 'confirmed')
  assert.ok(confirmed.customerList.text.includes('お客様の表にこの明細名はありません'))
  assert.ok(!JSON.stringify(confirmed).includes('Invented company 11'))
  const unlisted = String(oid())
  await collection('users').insertOne({ _id: oid(unlisted), email: unlisted + '@example.invalid', isActive: true, isEmailVerified: true, sessionVersion: 0 })
  const bytes = workbook([headers, row(18)])
  for (const body of [undefined, bytes]) {
    assert.equal((await listRequest(app, null, body)).status, 401)
    assert.equal((await listRequest(app, unlisted, body)).status, 404)
  }
  assert.equal((await listRequest(app, unlisted, Buffer.alloc(10 * 1024 * 1024 + 1))).status, 404)
  for (const name of ['financecustomerlistloads', 'financecustomerlistrows']) {
    assert.equal(await collection(name).countDocuments({ ownerId: oid(unlisted) }), 0)
  }
  const own = await listRequest(app, second, bytes)
  assert.equal(own.status, 200, 'list:18 listed account can post its own workbook')
  assert.ok(await collection('financecustomerlistrows').findOne({ ownerId: oid(second), name: row(18)[0] }))
  assert.ok(await collection('financecustomerlistrows').findOne({ ownerId: oid(ownerId), name: row(11)[0] }))
}

async function checkNoList(ownerId, uri, app) {
  const recordId = await storeOrder(ownerId, fixedId(1901))
  const read = route => app.api(app.token(ownerId), route)
  const { answer: parties, reads } = await profileListReads(() => read('finance-intake/records/' + recordId + '/seller'))
  const orders = await read('finance-intake/records'), navi = await naviReads(app, ownerId, recordId)
  const hashes = [parties, orders, navi.one, navi.list].map(value => createHash('sha256').update(JSON.stringify(value)).digest('hex'))
  console.log('list:19 complete JSON SHA-256', hashes.join(' '))
  assert.deepEqual(hashes, [
    '48df9d82d20addb38e0aa704d16ce45791dab47b0b558a6d56ebc9c67c467a82',
    '774c8e74ffcd4897d1b4ad491ede0c87ea41d708ade80f2f864d1097084dfdcd',
    '3b0d72a016c95c506d8d97fbb93e942ff828c64bd54fec357b64c823859b42fa',
    'a06cfdce520b41f5decf036853dbc6b773b0a12b09ccc2f5b8871ccc87718920'
  ], 'no-list detail, list and both Navi answers preserve the complete Build 2 JSON')
  assert.deepEqual(Object.keys(parties), ['website', 'sellers'])
  assert.deepEqual(Object.keys(navi.list.records[0]), ['id', 'revision', 'values', 'archived', 'identityReview', 'website', 'sellers'])
  assert.deepEqual(reads.map(r => r.find), ['financecustomerlistloads'], 'list:19 check for a finished list once, then stop')
}

async function checkOrderShapes(ownerId, uri, app) {
  const id = await storeOrder(ownerId)
  const read = route => app.api(app.token(ownerId), route)
  const host = ['irrelevant card name', 'T', 'Invented delivery company', 'T6000000000011', 'https://jp.mercari.com/another']
  await service(23).loadCustomerList({ ownerId, bytes: workbook([headers, row(11), host]), filename: 'invented.xlsx', source: 'command', apply: true })
  const registryHost = 'www.invoice-kohyo.nta.go.jp'
  const numberKey = require('../server/services/financeIntakeLookupService').intakeLookupKey(ownerId, 'number', registryHost, host[3])
  await collection('financeintakelookups').insertOne({ ownerId: oid(ownerId), key: numberKey, type: 'number', host: registryHost,
    shown: { number: host[3] }, taxPage: { number: host[3], state: 'absent', day: '2030-02-03' }, state: 'ready' })
  const detail = await read('finance-intake/records/' + id + '/seller')
  const { answer, reads } = await profileListReads(() => read('finance-intake/records'))
  assert.ok(detail.customerList, 'list:23 no list line from the stored order')
  assert.deepEqual(detail.customerList, answer.records[0].customerList)
  for (const company of ['Invented company 11', 'Invented delivery company']) assert.ok(detail.customerList.text.includes(company))
  assert.equal(reads.filter(r => r.find === 'financecustomerlistrows').length, 1, 'one row query for stores and hosts')
  assert.equal(detail.sellers[0].company, 'Invented company 11', 'list:23 store match stands in the seller block')
  assert.equal(detail.website.company, 'Invented delivery company')
  assert.match(detail.website.registryLine, /この番号はありません/, 'list:23 delivery block keeps its existing registry result')
  assert.deepEqual(answer.records[0].sellers, detail.sellers)
}

async function checkConfirmed(ownerId, uri) {
  const scope = { ownerId: oid(ownerId) }
  const payments = collection('financepayments')
  const name = 'Invented statement violet', company = 'Invented violet company'
  const number = 'T4000000000013'
  const cells = [row(11), [name, 'T', company, number, '', '', name],
    ['', '無', 'Invented second bank company', '', '', name]]
  await service(9).loadCustomerList({ ownerId, bytes: workbook([headers, ...cells]), filename: 'invented.xlsx', source: 'command', apply: true })
  const id = await storeOrder(ownerId), releasedOrder = await storeOrder(ownerId)
  const bank = oid(), otherBank = oid(), unconnected = oid()
  await collection('financebankaccounts').insertMany([['rakuten', bank], ['paypay', otherBank], ['', unconnected]].map(([provider, _id]) =>
    ({ ...scope, _id, name: 'Invented bank ' + _id, ...(provider ? { connection: { provider } } : {}) })))
  const allocation = (recordId, status = 'linked') => ({ status, target: { kind: 'intake', recordId } })
  const payment = (key, kind, source, allocations, description = name) => ({ ...scope, paymentKey: key, kind, source, description,
    date: '2030-02-02', amount: 31, revision: 1, updatedAt: new Date(), allocations })
  const card = payment('invented-card', 'card', { accountId: String(oid()) }, [allocation(id), allocation(id), allocation(releasedOrder, 'released')])
  await payments.insertOne(card)
  await payments.insertOne({ ...payment('invented-other-owner', 'card', {}, [allocation(id)], 'Invented foreign statement'), ownerId: oid() })
  const snapshot = () => payments.find({}).sort({ _id: 1 }).toArray()
  await withApp(uri, async app => {
    const api = route => app.api(app.token(ownerId), route)
    // Force the payment module to load and prove the throwing replacement is installed.
    const response = await fetch(app.origin + '/api/finance-payments/payments', { headers: { authorization: 'Bearer ' + app.token(ownerId) } })
    assert.equal(response.status, 500)
    await response.text()
    assert.ok(existsSync(path.join(app.dir, 'guard-loaded')), 'list:9 replaced the whole-account reader')
    async function read() {
      const before = await snapshot()
      const detail = await api('finance-intake/records/' + id + '/seller')
      const { answer, reads } = await profileListReads(() => api('finance-intake/records'), /\.financepayments$/)
      const list = answer.records.find(r => r.id === id)
      assert.equal(reads.length, 1, 'list:9 one payment query serves all displayed orders')
      const [query] = reads
      assert.equal(String(query.filter.ownerId), ownerId)
      assert.equal(query.filter.allocations.$elemMatch.status, 'linked')
      assert.deepEqual(new Set(query.filter.allocations.$elemMatch['target.recordId'].$in), new Set([id, releasedOrder]))
      assert.equal(query.projection.paymentKey, undefined, 'list:9 the display reads only snapshot and allocation fields')
      assert.deepEqual(list.customerList, detail.customerList, 'list:23 both shapes give the same confirmed names')
      assert.deepEqual(await snapshot(), before, 'list:9 allocations changed during display')
      return detail
    }
    const first = await read()
    assert.equal(first.customerList.lines[0].source, 'confirmed', 'list:9 the confirmed statement takes precedence over the store name')
    assert.deepEqual(first.customerList.lines.map(l => [l.name, l.company]), [[name, company]])
    assert.ok(first.customerList.text.includes('確定'))
    assert.equal(first.sellers[0].company, company)
    const released = await api('finance-intake/records/' + releasedOrder + '/seller')
    assert.equal(released.customerList.lines[0].source, 'store')
    const bankPayment = payment('invented-bank', 'bank', { bankAccountId: String(bank) }, [allocation(id)])
    await payments.insertOne(bankPayment)
    const same = await read()
    assert.deepEqual(same.customerList.lines.map(l => l.company), [company, company])
    assert.equal(same.sellers[0].company, company, 'several payments reaching the same sheet row can stand')
    const change = async fields => payments.updateOne({ ...scope, paymentKey: bankPayment.paymentKey }, { $set: fields, $currentDate: { updatedAt: true } })
    await change({ 'source.bankAccountId': String(otherBank) })
    const different = await read()
    assert.deepEqual(different.customerList.lines.map(l => l.company), [company, 'Invented second bank company'])
    assert.ok(!different.sellers[0].company, 'two different payment rows cannot stand')
    await change({ 'source.bankAccountId': String(unconnected) })
    const ambiguous = await read()
    assert.match(ambiguous.customerList.lines[1].text, /2 行あり、内容が異なります/)
    assert.ok(!ambiguous.sellers[0].company)
    await change({ description: 'Invented missing bank text' })
    const absent = await read()
    assert.match(absent.customerList.text, /お客様の表にこの明細名はありません/)
    assert.ok(!absent.sellers[0].company)
    const before = await snapshot()
    await service(9).runCustomerListPass(ownerId, require('../server/services/financeIntakeLookupService').intakeLookupKey)
    assert.ok(await collection('financeintakelookups').findOne({ ...scope, type: 'number', 'shown.number': number }),
      'list:20 an exact confirmed number gets a registry row even when it cannot stand')
    assert.deepEqual(await snapshot(), before, 'list:9 pass changed a confirmed payment')
  }, 0, 'payment')
}

async function signedInPage(app, ownerId, work) {
  const browser = await require('puppeteer-core').launch({ executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
    headless: true, pipe: true, userDataDir: path.join(app.dir, 'browser'), args: ['--disable-extensions', '--no-first-run'] })
  try {
    const page = await browser.newPage()
    await page.setRequestInterception(true)
    page.on('request', req => {
      const url = new URL(req.url())
      if (url.origin === app.origin || ['blob:', 'data:'].includes(url.protocol)) req.continue()
      else req.abort()
    })
    await page.goto(app.origin + '/login', { waitUntil: 'networkidle2' })
    await page.evaluate(session => localStorage.setItem('ohmyfinance_session', JSON.stringify(session)), {
      sessionId: randomUUID(), tokens: { accessToken: app.token(ownerId) }, user: { _id: ownerId, email: ownerId + '@example.invalid' }, organizations: []
    })
    return await work(page)
  } finally { await browser.close() }
}

async function checkSearch(ownerId, uri, app) {
  const recordId = await storeOrder(ownerId)
  await storeOrder(ownerId, String(oid()), 17)
  await loadEntries(ownerId, [11])
  const company = 'Invented company 11'
  const read = await naviReads(app, ownerId, recordId, company)
  const part = read.one.customerList
  assert.ok(part.text.includes(company))
  assert.deepEqual(read.context.customerList, part)
  const failures = []
  await signedInPage(app, ownerId, async page => {
    for (const width of [390, 1365]) {
      await page.setViewport({ width, height: 900 })
      await page.goto(app.origin + '/intake', { waitUntil: 'networkidle2' })
      const row = '[data-record="' + recordId + '"]'
      await page.waitForSelector(row, { visible: true })
      if (!(await page.$eval(row + ' [data-order-parties]', el => el.innerText)).includes(part.shortText)) failures.push('list line at ' + width)
      await page.type('input[type=search]', company)
      const found = await page.$$eval('[data-record]', els => els.map(el => el.dataset.record))
      if (found.length !== 1 || found[0] !== recordId) failures.push('list search at ' + width)
      await page.goto(app.origin + '/intake/' + recordId, { waitUntil: 'networkidle2' })
      await page.waitForSelector('[data-order-parties]', { visible: true })
      const visible = await page.$$eval('[data-order-parties] p', (nodes, text) =>
        nodes.some(el => el.innerText === text && el.offsetWidth > 0 && el.getBoundingClientRect().right <= innerWidth + 1), part.text)
      if (!visible) failures.push('detail paragraph at ' + width)
    }
  })
  if (read.list.records.length !== 1 || read.list.records[0].id !== recordId) failures.push('Navi company search')
  else assert.deepEqual(read.list.records[0].customerList, part)
  assert.deepEqual(failures, [], 'list:24 missing list display or search')
}

async function checkNumberJob(ownerId, uri) {
  const scope = { ownerId: oid(ownerId) }
  const rows = collection('financeintakelookups')
  const number = 'T6000000000011'
  const deliveryNumber = 'T5000000000012', deliveryUrl = 'https://delivery.example.invalid/order'
  const cells = [[row(11)[0], 'T', 'Invented registry company', number], [row(12)[0], 'T', 'Invented bad digit', 'T5000000000011'],
    [row(13)[0], 'T', 'Invented prefix only', 'T4000000000013'], ['', 'T', 'Invented delivery company', deliveryNumber, deliveryUrl]]
  const id = await storeOrder(ownerId)
  await storeOrder(ownerId)
  await storeOrder(ownerId, String(oid()), 12)
  await storeOrder(ownerId, String(oid()), '13 extra')
  const imported = new Date(Date.now() - 60000)
  await collection('financeintakerecords').updateMany(scope, { $set: { createdAt: imported, updatedAt: imported } })
  await service(20).loadCustomerList({ ownerId, bytes: workbook([headers, ...cells]), filename: 'invented.xlsx', source: 'command', apply: true })
  await collection('users').updateOne({ _id: scope.ownerId }, { $set: { twoFactorEnabled: true } })
  await collection('platformdevelopers').insertOne({ userId: scope.ownerId, addedAt: new Date() })
  await collection('financeintakelookupaccounts').insertOne({ ...scope, key: 'worker' })
  await withApp(uri, async app => {
    const call = (route, body) => app.api(app.token(ownerId), route, body)
    const detail = () => call('finance-intake/records/' + id + '/seller')
    // The pass's last step creates the row; the next pass's page step queues it.
    let numberRow
    for (let i = 0; i < 100 && !numberRow; i++) {
      numberRow = await rows.findOne({ ...scope, type: 'number', taxJobNumber: number })
      if (!numberRow) await pause(100)
    }
    assert.ok(numberRow, 'list:20 exact store number never acquired its page-alone job')
    assert.deepEqual(numberRow.shown, { number })
    assert.equal(numberRow.merchant, number)
    assert.equal(numberRow.repeat, true)
    assert.equal(await rows.countDocuments({ ...scope, type: 'number' }), 1, 'only one eligible number, even across two orders')
    assert.doesNotMatch(JSON.stringify(numberRow), /Invented entry|Invented registry|Invented bad|Invented prefix/)
    const ordinary = await rows.find({ ...scope, type: { $in: ['website', 'seller'] } }).sort({ type: -1 }).toArray()
    assert.deepEqual(ordinary.map(r => r.type), ['website', 'seller'])
    const retry = await rows.insertOne({ ...scope, key: 'invented-retry', type: 'seller', repeat: true, state: 'queued',
      merchantUrl: 'https://invented.example.invalid/retry', host: 'invented.example.invalid', newestOrderAt: new Date(0) })
    const card = await call('finance/accounts', { name: 'Invented worker card', primaryCard: '25551', cardIdentifiers: ['25551'],
      otpRecipient: 'fixture@example.invalid', otpMailbox: 'box@example.invalid' })
    const agent = await call('finance-chat/agents', { accountIds: [card.account._id], researchEnabled: true })
    const claim = async () => (await app.api(agent.token, 'finance-research/worker/intake/claim', {})).job
    for (const expected of [...ordinary.map(r => r._id), retry.insertedId]) assert.equal((await claim())?.id, String(expected))
    const job = await claim()
    assert.equal(job?.id, String(numberRow._id))
    assert.ok(job.instruction.includes('国税庁公表サイトのページだけ'))
    assert.equal(job.context.merchantUrl, 'https://www.invoice-kohyo.nta.go.jp/regno-search/detail?selRegNo=' + number.slice(1))
    assert.doesNotMatch(JSON.stringify(job), /Invented entry|Invented registry/)
    await rows.updateOne({ ...scope, _id: numberRow._id }, { $set: { attempts: 2, leaseUntil: new Date(0) } })
    assert.equal(await claim(), null)
    const unread = '国税庁公表サイトを読めませんでした'
    const before = await detail()
    assert.equal(before.sellers[0].registryLine, unread)
    assert.ok(before.customerList.text.includes(unread))
    assert.equal((await call('developer/sites/retry', { ownerId, reason: 'tax_unread' })).queued, 1)
    assert.equal((await claim())?.id, String(numberRow._id))
    const navi = await naviReads(app, ownerId, id)
    const args = { block: 'seller', change: 'company', company: 'Invented customer correction' }
    const fresh = await rows.findOne({ ...scope, _id: numberRow._id })
    await assert.rejects(navi.act('correct_intake_party', { ...args, lookupKey: fresh.key, revision: fresh.revision }, 3),
      /HTTP 409/, 'a correction can target only a displayed party')
    const displayed = navi.one.sellers[0]
    await navi.act('correct_intake_party', { ...args, lookupKey: displayed.lookupKey, revision: displayed.revision }, 4)
    const corrected = await detail()
    assert.equal(corrected.sellers[0].company, args.company)
    assert.ok(corrected.customerList.text.includes('Invented registry company'))
    const seller = await rows.findOne({ ...scope, key: displayed.lookupKey })
    assert.equal(seller.correction.before.text, displayed.text)
    assert.ok(seller.correction.before.text.includes('お客様の表より'))
    const listed = await call('developer/sites?ownerId=' + ownerId)
    const numberSummary = listed.rows.find(r => r.id === job.id)
    assert.equal(numberSummary.type, 'number')
    assert.doesNotMatch(JSON.stringify(numberSummary), /Invented entry|Invented registry/)
    await signedInPage(app, ownerId, async page => {
      await page.goto(app.origin + '/developer', { waitUntil: 'networkidle2' })
      const selector = '[data-lookup-id="' + job.id + '"] p'
      await page.waitForSelector(selector, { visible: true })
      assert.equal(await page.$eval(selector, el => el.innerText), '登録番号の確認 · ' + number, 'list:20 developer number label')
    })
  }, 1000)
  await collection('financeintakerecords').updateOne({ ...scope, _id: oid(id) },
    { $set: { 'values.merchantUrl': deliveryUrl, updatedAt: new Date() } })
  await service(20).runCustomerListPass(ownerId, require('../server/services/financeIntakeLookupService').intakeLookupKey)
  assert.ok(await rows.findOne({ ...scope, type: 'number', 'shown.number': deliveryNumber, state: 'ready' }),
    'list:20 a matching delivery host must create its own registry row')
}

// Opt in with OMF_CUSTOMER_LIST_CHECKS=5000. Time the complete records HTTP
// response including parsing its JSON, on the same orders before and after loading.
async function measureOrderList(ownerId, uri, app) {
  const orders = Array.from({ length: 5000 }, (_, i) => ({ ownerId: oid(ownerId), key: 'invented-' + i,
    values: { merchant: 'Invented entry ' + i, purchaseDate: '2030-02-02', purchaseState: 'purchased',
      merchantUrl: 'https://jp.mercari.com/shops/product/invented' + i }, revision: 1, updatedAt: new Date('2030-02-03') }))
  await collection('financeintakerecords').insertMany(orders)
  const read = () => app.api(app.token(ownerId), 'finance-intake/records')
  async function measure(hasList) {
    const times = []
    for (let i = 0; i < 3; i++) {
      const at = performance.now()
      const { records } = await read()
      times.push(Math.round(performance.now() - at))
      assert.equal(records.length, 5000)
      assert.ok(records.every(r => hasList ? r.customerList?.lines[0]?.company === r.values.merchant.replace('entry', 'company') : !r.customerList))
    }
    return times
  }
  const before = await measure(false)
  await loadEntries(ownerId, Array.from({ length: 12000 }, (_, i) => i))
  assert.equal(await collection('financecustomerlistrows').countDocuments({ ownerId: oid(ownerId) }), 12000)
  const after = await measure(true)
  const { reads } = await profileListReads(read)
  console.log('5000 orders / 12000 list rows; HTTP+JSON milliseconds without list:', before.join(', '),
    'with list:', after.join(', '), 'customer-list queries:', reads.map(r => r.find).join(', '))
  assert.equal(reads.filter(r => r.find === 'financecustomerlistrows').length, 1)
}

// OMF_CUSTOMER_LIST_CHECKS=5001. Half the orders fit a paired card. The other
// half require the store-name read. Time publication and the unchanged tick.
async function measureFitPass(ownerId) {
  const scope = { ownerId: oid(ownerId) }, card = oid(), label = 'Invented timed card'
  const records = collection('financeintakerecords'), started = new Date()
  const orders = Array.from({ length: 5000 }, (_, i) => ({ ...scope, key: 'invented-performance-' + i, updatedAt: started,
    values: { merchant: row(i)[0], merchantUrl: 'https://jp.mercari.com/shops/product/invented' + i,
      purchaseDate: '2030-02-02', amount: String(30000 + i) }, extra: { 決済方法: label } }))
  await records.insertMany(orders)
  await loadEntries(ownerId, Array.from({ length: 12000 }, (_, i) => i))
  await collection('financecustomerlistpairs').insertOne({ ...scope, label, cardAccountId: card })
  const rows = orders.slice(0, 2500).map((order, i) => ({ key: 'invented-key-' + i, line: i + 2, kind: 'expense',
    purchaseDate: '2030-02-03', amount: Number(order.values.amount), description: order.values.merchant }))
  await collection('financeimports').insertOne({ ...scope, accountId: card, hash: 'invented-measurement', rows,
    period: { start: '2030-02-01', end: '2030-03-20' }, updatedAt: started })
  assert.equal(await collection('financecustomerlistrows').countDocuments(scope), 12000)
  const key = require('../server/services/financeIntakeLookupService').intakeLookupKey
  const elapsed = async () => {
    const start = performance.now()
    await service(12).runCustomerListPass(ownerId, key)
    return Math.round((performance.now() - start) * 10) / 10
  }
  const changed = [], unchanged = []
  for (let i = 0; i < 3; i++) {
    await records.updateOne({ ...scope, key: orders[0].key }, { $currentDate: { updatedAt: true } })
    changed.push(await elapsed())
    unchanged.push(await elapsed())
    for (const state of ['one', 'none']) assert.equal(await collection('financecustomerlistfits').countDocuments({ ...scope, state }), 2500)
  }
  console.log('5000 orders / 12000 list rows / 2500 active card lines; changed pass ms:', changed.join(', '), 'unchanged ms:', unchanged.join(', '))
}
function listRequest(app, ownerId, bytes, name = 'invented.xlsx') {
  return fetch(app.origin + '/api/finance-intake/customer-list?name=' + encodeURIComponent(name), {
    method: bytes === undefined ? 'GET' : 'POST',
    headers: { ...(ownerId ? { authorization: 'Bearer ' + app.token(ownerId) } : {}),
      'content-type': name.endsWith('.csv') ? 'text/csv' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
    body: bytes
  })
}

async function noStoredMarker(marker) {
  const db = mongoose.connection.db
  for (const { name } of await db.listCollections().toArray()) {
    for await (const doc of db.collection(name).find({})) {
      assert.ok(!JSON.stringify(doc).includes(marker), 'private cell persisted in ' + name)
    }
  }
}

async function checkOneSheet(ownerId, uri) {
  // The twelve shapes of test 1, in this integration's header order.
  const valid = 'T6000000000011', invalid = 'T5000000000011'
  const cells = [headers, ['Ａ０１', 'T', 'Invented A', valid, '', '', 'Invented bank A'],
    ['', 'T', 'Invented B', invalid, '', 'Invented bank B'], ['Invented C', 'T', 'Invented C', 'previous ' + valid],
    ['Invented D', '無', 'Invented D', '無'], ['Invented E', '無', 'Invented E', '不明'],
    ['', 'T', 'Invented F', '', 'https://first.example.invalid/order/7'], ['Invented G', '対象外', 'Invented G', '分類用の文'],
    ['Invented H', '無', 'Invented H', valid], ['', 'T', 'Invented I', '123', '', '', 'Invented I'],
    ['Invented J', 'T', 'Invented J', 'T123'], ['', 'T', 'Invented without name', valid], ['Invented without company', 'T', '', valid]]
  const counts = { read: 12, kept: 11, noName: 1, noCompany: 1 }
  const marker = 'INVENTED-PRIVATE-SHEET-' + randomUUID()
  const books = [0, 1, 2].map(hidden => workbook(cells, { marker, hidden }))
  const scope = { ownerId: oid(ownerId) }
  let captured
  await withApp(uri, async app => {
    captured = app.logs
    for (const bytes of books) {
      const response = await listRequest(app, ownerId, bytes)
      assert.ok(!existsSync(path.join(app.dir, 'worksheet-read')), 'list:2 second sheet guard ran after a worksheet read')
      assert.equal(response.status, 400, 'list:2 refuse multiple sheets before reading cells')
      const message = await response.text()
      assert.match(message, /one sheet/i)
      assert.ok(!message.includes(marker))
    }
    assert.equal(await collection('financecustomerlistloads').countDocuments(scope), 0)
    assert.equal(await collection('financecustomerlistrows').countDocuments(scope), 0)
    await noStoredMarker(marker)
    assert.deepEqual(await fs.readdir(app.dataDir), [], 'refused files left bytes in the data folder')
    // Positive control for the throwing parser used in every preceding request.
    const single = await listRequest(app, ownerId, workbook(cells))
    assert.ok(single.status >= 400)
    assert.ok(existsSync(path.join(app.dir, 'worksheet-read')), 'list:2 one sheet must reach the instrumented cell reader')
  }, 0, 'worksheet')
  assert.ok(!captured().includes(marker), 'second-sheet cell in app logs')

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'customer-list-first-sheet-'))
  try {
    const file = path.join(dir, 'invented.xlsx')
    await fs.writeFile(file, books[1])
    const command = await runCommand(uri, ['load', ownerId, file, '--apply'])
    assert.match(command.stdout, /APPLY/)
    assert.ok(!(command.stdout + command.stderr).includes(marker))
    assert.deepEqual((await service(2).currentCustomerList(ownerId)).counts, counts)
    assert.equal(await collection('financecustomerlistrows').countDocuments(scope), 11)
    await noStoredMarker(marker)
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
}

async function checkHeaders(ownerId, uri, app) {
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
  const csv = '\uFEFF' + XLSX.utils.sheet_to_csv(XLSX.utils.aoa_to_sheet(extra))
  const posted = await listRequest(app, ownerId, Buffer.from(csv), 'invented.csv')
  assert.equal(posted.status, 200, 'list:3 listed account uploads one CSV sheet')
  const published = await currentCustomerList(ownerId)
  assert.equal(published.source, 'route')
  assert.equal(published.hash, createHash('sha256').update(csv).digest('hex'))
  const status = await (await listRequest(app, ownerId)).json()
  assert.deepEqual(status, { day: new Date(+published.finishedAt + 9 * 3600000).toISOString().slice(0, 10), counts: published.counts })
  const refused = await listRequest(app, ownerId, workbook(wrong))
  assert.equal(refused.status, 400)
  assert.ok(missing({ message: await refused.text() }), 'refusal only names missing headers')
  assert.equal((await listRequest(app, ownerId, Buffer.alloc(10 * 1024 * 1024 + 1))).status, 413)
  const tooLong = [headers.join(','), ...Array(50001).fill('Invented name')].join('\n')
  assert.equal((await listRequest(app, ownerId, Buffer.from(tooLong), 'invented.csv')).status, 413)
  assert.equal(String((await currentCustomerList(ownerId))._id), String(published._id))
  await noStoredMarker(marker)
  assert.ok(!app.logs().includes(marker))
  assert.deepEqual(await fs.readdir(app.dataDir), [], 'list upload must not retain file bytes')
}

async function checkReplace(ownerId, uri, app) {
  const { currentCustomerList } = service(4)
  const { CustomerListRow: Rows, CustomerListLoad: Loads } = require('../server/models/FinanceCustomerList')
  const lookup = async name => {
    const load = await currentCustomerList(ownerId)
    return Rows.findOne({ ownerId, loadId: load._id, column: 'カード', foldedName: name.toLowerCase() }).lean()
  }
  await loadEntries(ownerId, [10, 11])
  const orderId = await storeOrder(ownerId)
  const visible = async () => (await app.api(app.token(ownerId), 'finance-intake/records/' + orderId + '/seller')).customerList?.text || ''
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
    assert.match(await visible(), /Invented company 11/, 'list:4 order must still show the old company during a replacement')
    assert.equal(await lookup('Invented entry 100'), null)
    await assert.rejects(loadEntries(ownerId, [12]), /in progress/i, 'concurrent load must retry')
  } finally {
    finish.resolve()
    try { await load } finally { Rows.insertMany = insert }
  }
  assert.deepEqual(batches, [1000, 2])
  assert.equal(await lookup('Invented entry 11'), null)
  assert.match(await visible(), /お客様の表にこの明細名はありません/, 'list:4 removed store name must leave the order')
  assert.equal((await lookup('Invented entry 100')).company, 'Invented company 100')
  assert.equal(await Rows.countDocuments({ ownerId, loadId: { $in: [original._id, abandoned._id] } }), 0)
  assert.equal(await Loads.countDocuments({ ownerId, finishedAt: { $type: 'date' } }), 2)
  await checkCompetingLoad(app, 'before')
  await checkCompetingLoad(app, 'after')
}

async function checkCompetingLoad(app, when) {
  const ownerId = String(oid())
  await listAccount(ownerId)
  const { CustomerListLoad: Loads, CustomerListRow: Rows } = require('../server/models/FinanceCustomerList')
  const listen = Server.prototype.listen, update = Loads.updateOne
  // Give the command its own host lock. The separate HTTP server keeps its normal lock.
  Server.prototype.listen = function(endpoint, ...args) {
    if (typeof endpoint === 'string') endpoint = endpoint.replace('ohmyfinance-customer-list-reader', 'omf-' + ownerId.slice(-12))
    return listen.call(this, endpoint, ...args)
  }
  let winner
  Loads.updateOne = async function(filter, changes, ...args) {
    const publish = () => update.call(this, filter, changes, ...args).exec()
    const published = when === 'after' ? await publish() : null
    const response = await listRequest(app, ownerId, workbook([headers, row(72)]))
    assert.equal(response.status, 200, 'the other host completes its load')
    winner = await service(4).currentCustomerList(ownerId)
    return published || publish()
  }
  try {
    if (when === 'before') {
      await assert.rejects(loadEntries(ownerId, [71]), { statusCode: 409 }, 'list:4 displaced load must stop with a conflict')
    } else {
      await loadEntries(ownerId, [71])
    }
    const current = await service(4).currentCustomerList(ownerId)
    assert.equal(String(current._id), String(winner._id))
    assert.deepEqual(await Rows.distinct('name', { ownerId, loadId: current._id }), [row(72)[0]],
      'list:4 delayed cleanup must preserve the winning rows')
  } finally {
    Loads.updateOne = update
    Server.prototype.listen = listen
  }
}

async function runCommand(uri, args) {
  const cli = require.resolve('tsx/cli')
  return promisify(execFile)(process.execPath, [cli, path.resolve(__dirname, 'manage-customer-list.ts'), ...args], {
    env: { ...process.env, MONGO_URI: uri }, windowsHide: true, timeout: 30000
  })
}

async function checkPairing(ownerId, uri) {
  const scope = { ownerId: oid(ownerId) }, other = oid()
  const cards = [oid(), oid()], bank = oid(), foreign = oid()
  const label = 'Invented card'
  const accounts = collection('financialaccounts'), imports = collection('financeimports')
  for (const [i, _id] of [...cards, foreign].entries()) {
    await accounts.insertOne({ _id, ownerId: i === 2 ? other : scope.ownerId, provider: 'amex', name: 'Invented card account ' + i, cardIdentifiers: [String(41200 + i)] })
  }
  await collection('financebankaccounts').insertOne({ ...scope, _id: bank, name: 'Invented bank' })
  await loadEntries(ownerId, [11])
  await storeOrder(ownerId)
  const line = { key: 'invented-expense', line: 2, kind: 'expense', purchaseDate: '2030-02-02', amount: 31, description: 'Invented private statement' }
  for (const [i, batch] of [{ accountId: cards[0] }, { accountId: cards[0] },
    { accountId: cards[0], sourceStatus: 'pending', rows: [{ ...line, key: 'invented-forecast' }] },
    { accountId: cards[1], rows: [{ ...line, purchaseDate: '2030-02-03' }] }].entries()) {
    await imports.insertOne({ ...scope, hash: 'invented-' + i, period: { start: '2030-02-01', end: '2030-02-28' }, rows: [line], ...batch })
  }
  const command = (...args) => runCommand(uri, ['pair', args[0], ownerId, ...args.slice(1).map(String)])
  const show = async () => {
    const result = await command('show')
    assert.doesNotMatch(result.stdout, /Invented private statement|Invented company/)
    return JSON.parse(result.stdout).filter(r => r.label === label)
  }
  let result
  try { result = await show() } catch (e) { assert.fail('list:10 pair show cannot count the label against each owned card: ' + e.stderr) }
  assert.deepEqual(result.map(r => [r.cardAccountId, r.sameDayOrders, r.paired]), [[String(cards[0]), 1, false], [String(cards[1]), 0, false]])
  assert.match((await command('set', label, cards[0])).stdout, /DRY RUN/)
  assert.ok(!(await show()).some(r => r.paired), 'pair set defaults to a preview')
  for (const rejected of [bank, foreign]) {
    await assert.rejects(command('set', label, rejected, '--apply'), e => e.stderr.includes('Card account not found'), 'list:10 accepts only an owned card')
  }
  await command('set', label, cards[0], '--apply')
  await command('set', label, cards[1], '--apply')
  assert.deepEqual((await show()).filter(r => r.paired).map(r => r.cardAccountId), [String(cards[1])])
  assert.equal(await collection('financecustomerlistpairs').countDocuments(scope), 1)
}

const waiting = '明細との照合前です', noFit = '金額と日付が一致する明細はありません'
const noCard = 'このお支払い方法の明細はOMFにありません', several = '金額と日付が一致する明細が複数あります'
const fitBasis = '金額と日付が一致する明細（未確認）'
async function paymentScenario(ownerId, app) {
  const scope = { ownerId: oid(ownerId) }, card = oid(), label = 'Invented card'
  const id = await storeOrder(ownerId), now = new Date()
  const records = collection('financeintakerecords'), payments = collection('financepayments')
  await records.updateOne({ ...scope, _id: oid(id) }, { $set: { updatedAt: now } })
  const name = 'Invented fit statement', number = 'T4000000000013'
  await service(12).loadCustomerList({ ownerId, bytes: workbook([headers, [name, 'T', 'Invented fit company', number]]),
    filename: 'invented.xlsx', source: 'command', apply: true })
  const pair = async (cardAccountId = card) => collection('financecustomerlistpairs').updateOne({ ...scope, label },
    { $set: { cardAccountId, updatedAt: new Date() } }, { upsert: true })
  const line = { key: 'invented-fit', line: 2, purchaseDate: '2030-02-03', amount: 31, kind: 'expense', description: name }
  const batch = async (rows, extra = {}) => collection('financeimports').insertOne({ ...scope, accountId: card, hash: String(oid()),
    period: { start: '2030-02-01', end: '2030-03-20' }, updatedAt: new Date(), rows, ...extra })
  const pass = () => service(12).runCustomerListPass(ownerId, require('../server/services/financeIntakeLookupService').intakeLookupKey)
  const read = record => app.api(app.token(ownerId), 'finance-intake/records/' + (record || id) + '/seller')
  const list = async () => (await app.api(app.token(ownerId), 'finance-intake/records')).records
  const snapshot = () => payments.find(scope).sort({ _id: 1 }).toArray()
  const step = async () => {
    const before = await snapshot()
    await pass()
    assert.deepEqual(await snapshot(), before, 'list:10 pass wrote an allocation')
  }
  return { id, number, name, card, label, line, records, payments, scope, pair, batch, pass, step, read, list }
}

async function checkStoredFits(ownerId, uri, app) {
  await checkPairing(ownerId, uri)
  // Keep the command's count examples apart from the bidirectional fit cases.
  const account = String(oid())
  await listAccount(account)
  const s = await paymentScenario(account, app)
  const host = 'jp.mercari.com', address = 'https://' + host + '/shops/product/invented'
  const { intakeLookupKey } = require('../server/services/financeIntakeLookupService')
  await collection('financeintakelookups').insertMany([
    { ...s.scope, type: 'website', key: intakeLookupKey(account, 'website', host), host, state: 'ready', kind: '出店者が販売', updatedAt: new Date() },
    { ...s.scope, type: 'seller', key: intakeLookupKey(account, 'seller', host, address), host, state: 'failed', failure: 'timed_out', updatedAt: new Date() }
  ])
  const beforeFit = (await s.read()).sellers
  assert.match(beforeFit[0].status, /制限時間/)
  await s.pair()
  const { buildSourceReferences } = await import('../shared/finance-import-overlap.mjs')
  const forecastRow = { ...s.line, cardIdentifier: '4567', provider: 'aplus', pendingPaymentMonth: '2030-03' }
  const forecast = { ...s.scope, accountId: s.card, _id: oid(), hash: 'a'.repeat(64), sourceStatus: 'pending',
    provider: 'aplus', rows: [forecastRow] }
  const billedRow = { ...forecastRow, key: 'invented-billed', pendingPaymentMonth: '', statementMonth: '2030-03' }
  const statement = { ...s.scope, accountId: s.card, _id: oid(), hash: 'b'.repeat(64), provider: 'aplus', rows: [billedRow] }
  const sourceReferences = buildSourceReferences(statement, [forecast])
  assert.equal(sourceReferences.groups[0]?.match, 'pending_purchase')
  await s.batch(forecast.rows, forecast)
  await s.batch(statement.rows, { ...statement, sourceReferences })
  await s.step()
  const paymentKey = 'card:' + s.card + ':' + s.line.key
  assert.ok(await collection('financecustomerlistfits').findOne({ ...s.scope, orderId: oid(s.id), state: 'one', paymentKey }),
    'list:10 the pass must find the billed statement under the forecast key')
  await s.batch([s.line])
  await s.batch([s.line])
  const allocation = { status: 'released', target: { kind: 'intake', recordId: s.id } }
  await s.payments.insertOne({ ...s.scope, paymentKey, kind: 'card', source: { accountId: String(s.card) }, description: s.name,
    updatedAt: new Date(), allocations: [allocation] })
  await s.step()
  const first = await s.read()
  assert.ok(first.customerList.text.includes(fitBasis), 'list:10 missing stored fit on the order')
  assert.ok(first.customerList.text.includes('Invented fit company'))
  assert.match(first.customerList.shortText, /未確認/, 'list:10 the compact order list marks a fit unconfirmed')
  assert.deepEqual((await s.list()).find(r => r.id === s.id).customerList, first.customerList, 'list:23 both shapes give the same fit')
  assert.ok(!first.sellers[0].company)
  assert.deepEqual(first.sellers, beforeFit)
  const stored = await collection('financecustomerlistfits').findOne({ ...s.scope, orderId: oid(s.id), state: 'one' })
  assert.deepEqual([stored?.paymentKey, stored?.kind, stored?.name, stored?.date, stored?.amount], [paymentKey, 'card', s.name, s.line.purchaseDate, 31])
  assert.equal(await collection('financeintakelookups').countDocuments({ ...s.scope, type: 'number' }), 0, 'list:20 fit number never queued')
  const rival = await storeOrder(account)
  await s.step()
  for (const id of [s.id, rival]) assert.ok((await s.read(id)).customerList.text.includes(several))
  await s.records.updateOne({ ...s.scope, _id: oid(rival) }, { $set: { archived: true }, $currentDate: { updatedAt: true } })
  await s.step()
  assert.ok((await s.read()).customerList.text.includes(fitBasis))
  const pay = fields => s.payments.updateOne({ ...s.scope, paymentKey }, { $set: fields, $inc: { revision: 1 }, $currentDate: { updatedAt: true } })
  await pay({ 'allocations.0.status': 'linked', 'allocations.0.target.recordId': rival, description: 'Invented unmatched snapshot' })
  await s.step()
  assert.ok((await s.read()).customerList.text.includes(noFit), 'a line already allocated elsewhere cannot fit')
  await pay({ 'allocations.0.target.recordId': s.id, description: s.name + ' extra' })
  const confirmed = await s.read()
  assert.ok(confirmed.customerList.text.includes('明細名の先頭が表の明細名と一致（未確認）'))
  assert.equal(confirmed.customerList.lines[0].source, 'confirmed', 'confirmed payment supersedes a stored fit immediately')
  assert.ok(!confirmed.sellers[0].company)
  await s.step()
  assert.equal(await collection('financeintakelookups').countDocuments({ ...s.scope, type: 'number' }), 0, 'list:20 prefix number never queued')
}

async function checkFitCard(ownerId, uri, app) {
  const s = await paymentScenario(ownerId, app)
  await s.batch([s.line])
  await s.step()
  assert.ok((await s.read()).customerList.text.includes(noCard), 'list:11 an unpaired order names its missing statement')
  await s.pair(oid())
  await s.step()
  assert.ok((await s.read()).customerList.text.includes(waiting), 'list:11 another card cannot fit')
  await s.pair()
  await s.step()
  assert.ok((await s.read()).customerList.text.includes(fitBasis), 'changing the pairing revisits the order')
}

async function checkFitPeriod(ownerId, uri, app) {
  const s = await paymentScenario(ownerId, app)
  await s.pair()
  assert.ok((await s.read()).customerList.text.includes(waiting), 'list:12 paired order before first pass')
  await s.step()
  assert.ok((await s.read()).customerList.text.includes(waiting))
  await s.batch([], { period: { start: '2030-02-01', end: '2030-02-12' } })
  await s.batch([s.line], { sourceStatus: 'pending' })
  await s.step()
  assert.ok((await s.read()).customerList.text.includes(waiting))
  await s.batch([{ ...s.line, kind: 'repayment' }, { ...s.line, key: 'two-days', purchaseDate: '2030-02-04' }],
    { period: { start: '2030-02-13', end: '2030-03-05' } })
  await s.step()
  assert.ok((await s.read()).customerList.text.includes(noFit), 'list:12 a covered day with no eligible expense')
  const counted = []
  mongoose.set('debug', (name, method) => counted.push(name + '.' + method))
  try { await s.pass() } finally { mongoose.set('debug', false) }
  assert.equal(counted.length, 4, 'list:12 unchanged step must stop at four questions: ' + counted.join(', '))
  console.log('list:12 unchanged pass:', counted.join(', '))
}

async function checkPaidUnder(ownerId, uri, app) {
  const s = await paymentScenario(ownerId, app)
  const kind = 'オークション送金リスト'
  await s.records.updateOne({ ...s.scope, _id: oid(s.id) }, { $set: { 'extra.ファイルの種類': kind, 'values.orderId': 'invented-paying' } })
  const child = await storeOrder(ownerId)
  await s.records.updateOne({ ...s.scope, _id: oid(child) }, { $set: { extra: { 'ファイルの種類': kind, 'まとめ払い先': 'invented-paying' }, 'values.amount': '' } })
  await s.pair()
  await s.batch([s.line])
  await s.step()
  const detail = await s.read(child)
  assert.ok(detail.customerList.text.includes('まとめ払い先の明細'), 'list:13 child shows the paying auction basis')
  assert.ok(detail.customerList.text.includes(s.name))
  assert.deepEqual((await s.list()).find(r => r.id === child).customerList, detail.customerList)
}

async function checkShortLoad(ownerId, uri, app) {
  const { currentCustomerList } = service(5)
  await loadEntries(ownerId, [1, 2, 3, 4])
  const original = await currentCustomerList(ownerId)
  await assert.rejects(loadEntries(ownerId, [1]), /fewer than half/, 'list:5 short load accepted')
  assert.equal(String((await currentCustomerList(ownerId))._id), String(original._id))
  const refused = await listRequest(app, ownerId, workbook([headers, row(1)]))
  assert.equal(refused.status, 409, 'list:5 short route load keeps the previous list')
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
  const mongo = await MongoMemoryServer.create({ instance: { ip: '127.0.0.1', dbName: 'customer_list_checks' }, spawn: { windowsHide: true } })
  try {
    const uri = mongo.getUri('customer_list_checks')
    await mongoose.connect(uri)
    const selected = process.env.OMF_CUSTOMER_LIST_CHECKS ? process.env.OMF_CUSTOMER_LIST_CHECKS.split(',') : null
    // The queue-priority test owns the first worker claim in this disposable database.
    const checks = [[20, checkNumberJob], [9, checkConfirmed], [2, checkOneSheet], [10, checkStoredFits], [11, checkFitCard], [12, checkFitPeriod], [13, checkPaidUnder],
      [3, checkHeaders], [4, checkReplace], [5, checkShortLoad], [18, checkAccount], [19, checkNoList],
      [22, checkAnchors], [23, checkOrderShapes], [24, checkSearch], [5000, measureOrderList], [5001, measureFitPass]]
      .filter(([id]) => selected ? selected.includes(String(id)) : id < 5000)
    async function run(groups, app) {
      for (const [id, check] of groups) {
        const ownerId = fixedId(id)
        await listAccount(ownerId)
        try {
          await check(ownerId, uri, app)
          console.log('PASS list:' + id)
        } catch (err) {
          console.error('FAIL list:' + id, err)
          process.exitCode = 1
        }
      }
    }
    await run(checks.filter(([id]) => [2, 9, 20].includes(id)))
    const remaining = checks.filter(([id]) => ![2, 9, 20].includes(id))
    if (remaining.some(([id]) => [3, 4, 5, 10, 11, 12, 13, 18, 19, 23, 24, 5000].includes(id))) await withApp(uri, app => run(remaining, app))
    else await run(remaining)
  } finally {
    await mongoose.disconnect()
    await mongo.stop()
  }
}
main().catch(err => { console.error(err); process.exitCode = 1 })

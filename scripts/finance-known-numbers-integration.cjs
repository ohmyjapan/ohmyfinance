'use strict'
// Run with node against the built app. Each run creates its own loopback server and MongoDB.
// OMF_KNOWN_APP_ROOT selects a compiled fixture copy and OMF_KNOWN_WORKER_FILE a changed copy of the worker module.
// Every shop, company and number is invented.
// Check 1 drives the real read_page tool and the real worker class; checks 18, 19 and 28 to 31 drive the real
// worker class with a stubbed interpreter; the other workers post over HTTP.
// Checks 21 to 27 are the retry rule for a failed lookup, 28 to 31 the page reads the worker sets aside,
// 32 to 35 the seller's own answer under a site without a kind, the number row for a stored seller, and two protections.
// Check 36 is the failed seller lookup of a site that sells its own goods: not retried, with its two exceptions.
// Check 37 is the seller lookup that finished with no company found: retried under the failed lookup's rule.
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { once } = require('node:events')
const { pathToFileURL } = require('node:url')
const { setTimeout: pause } = require('node:timers/promises')
const { MongoMemoryServer } = require('mongodb-memory-server')
const mongoose = require('mongoose')
const jwt = require('jsonwebtoken')
const XLSX = require('xlsx')
const root = path.resolve(__dirname, '..')
const appRoot = path.resolve(process.env.OMF_KNOWN_APP_ROOT || root)
const workerModule = name => import(pathToFileURL(path.join(root, 'research-worker', name)).href)
const dbName = 'known_number_regression'
const passMs = 1000
const hash = text => crypto.createHash('sha256').update(text).digest('hex')
const freshId = () => new mongoose.Types.ObjectId()
const legalName = '株式会社テスト青葉'
const number = 'T1234567800001'
const secretSummary = 'Developer-only invented observation'
const evidenceMarker = 'Invented evidence marker'
const savedNote = /保存済みの番号（調査日 \d{4}-\d\d-\d\d）/
const otherListNote = '保存済みの番号（銀行・カードの表）'
const ownListNote = 'お客様の表より'
const noKind = '販売者の種別を確認できませんでした'
const retryNote = '次回の定期処理でもう一度調べます'

// A registration number with a valid check digit for twelve invented base digits.
function listNumber(base) {
  let sum = 0
  for (let i = 0; i < 12; i++) sum += Number(base[i]) * (i % 2 === 0 ? 2 : 1)
  return 'T' + (9 - sum % 9) + base
}
function captured(url, text, id) {
  return { id, kind: 'web', title: 'Invented page', url, text, hash: hash(text), capturedAt: new Date().toISOString() }
}
const taxUrl = value => 'https://www.invoice-kohyo.nta.go.jp/regno-search/detail?selRegNo=' + value.slice(1)
function taxCapture(value, name = legalName) {
  const text = ['登録番号で検索', name + 'の情報', '最新情報', '登録番号', [...value].join(' '), '氏名又は名称', name,
    '登録年月日', '令和5年10月1日', '本店又は主たる事務所の所在地', '架空市', '最終更新年月日', '令和6年1月1日', '履歴情報'].join('\n')
  return { ...captured(taxUrl(value), text, 's9'), capturedAt: '2024-01-30T16:00:00Z' }
}
// One invented answer. A website job cites its company page; a seller job cites the item page.
// pdf: the number stands only in a PDF on the shop's own host. kindHost: the kind is quoted from that host.
function answer(job, { kind = '自社販売', company = legalName, invoice = number, pdf = '', kindHost = '' } = {}) {
  const base = new URL(job.context.merchantUrl)
  const page = captured(base.pathname === '/' ? base.origin + '/company' : base.href,
    [company, pdf ? '' : invoice, '直営の店です。', evidenceMarker].filter(Boolean).join(' '), 's1')
  const sources = [...job.sources, page]
  const report = { summary: secretSummary, question: '', findings: [], supplier: null }
  if (company) {
    const citations = [{ sourceId: page.id, quote: company }]
    if (invoice && pdf) {
      const text = 'Page 1\n登録番号 ' + invoice
      sources.push({ id: 's2', kind: 'document', title: 'Invented PDF', url: base.origin + '/docs/invoice.pdf', text,
        hash: hash(text), capturedAt: new Date().toISOString(), ...(pdf === 'marked' ? { publicPage: true } : {}) })
      citations.push({ sourceId: 's2', quote: invoice })
    } else if (invoice) citations.push({ sourceId: page.id, quote: invoice })
    report.supplier = { shopName: '架空商店', legalName: company, invoiceNumber: invoice, citations }
  }
  if (kind) {
    let source = page, quote = '直営の店です。'
    if (kindHost) {
      source = captured('https://' + kindHost + '/guide', '各店舗が販売します。', 's3')
      quote = source.text
      sources.push(source)
    }
    report.findings.push({ field: 'companyInfo', basis: 'reasoned', valueJson: JSON.stringify(kind), reason: '掲載されている説明',
      citations: [{ sourceId: source.id, quote }] })
  }
  return { sources, report }
}
const shopHeaders = ['번호(NO)', '현재상태(現在ステタス)', '사이트(サイト)', '물품정보(商品情報)', '스토어(ストア)', '주문번호(注文番号)',
  '결제일(決済日)', '상품가(商品価)', '수량(数量)', '국내송료(国内送料)', '국내송금료(国内送金料)', '소비세(消費税)', '추가금(追加金)',
  '차감금(差し引き金)', '포인트(point)', '지불액(支払金)', '현지주문총액', '주문일(注文日)', '주문자(注文者)', '결제방식(決済方法)', '송료지불(送料支払)']
// items: [address, shop name]. Order numbers carry the file label so two files never share one.
function shopFile(label, items) {
  const tr = cells => '<tr>' + cells.map(v => '<td>' + v + '</td>').join('') + '</tr>'
  return Buffer.from('﻿<table>' + tr(['구매 주문 리스트']) + '</table><table>' + tr(shopHeaders) +
    items.map(([address, shop], i) => tr([i + 1, '주문완료', address, 'Invented item ' + i, shop,
      label + '-' + i, '2020-01-02', 1, 1, 0, 0, 0, 0, 0, 0, 1, 1, '2020-01-03', 'test', '', ''])).join('') + '</table>')
}
const listHeaders = ['会社名', 'T番号', 'T番号7', 'カード', '楽天銀行', 'PAYPAY銀行', '代引き']
function listFile(entries) {
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([listHeaders, ...entries]), 'Invented')
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })
}
const siteEntry = (host, company, value, status = 'T') => [company, value, status, '', '', '', host]
const filler = n => Array.from({ length: n }, (_, i) => ['Invented filler company ' + i, '', '無', 'Invented filler statement ' + i, '', '', ''])

async function until(message, read, timeout = 15000) {
  const end = Date.now() + timeout
  do {
    const result = await read()
    if (result) return result
    await pause(75)
  } while (Date.now() < end)
  assert.fail(message)
}

async function main() {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'omf-known-'))
  let mongo, server, closed
  const failed = []
  try {
    const binary = [process.env.OMF_MONGOD_BINARY, ...[root, path.dirname(root)].map(dir =>
      path.join(dir, 'node_modules/.cache/mongodb-memory-server/mongod-x64-win32-8.2.1.exe'))].find(p => p && fs.existsSync(p))
    mongo = await MongoMemoryServer.create({ binary: binary ? { systemBinary: binary, version: '8.2.1' } : undefined,
      instance: { launchTimeout: 300000 }, spawn: { windowsHide: true } })
    const uri = mongo.getUri(dbName)
    const secret = crypto.randomBytes(32).toString('hex')
    const listener = net.createServer()
    listener.listen(0, '127.0.0.1')
    await once(listener, 'listening')
    const port = listener.address().port
    await new Promise(resolve => listener.close(resolve))
    const origin = 'http://127.0.0.1:' + port
    const env = { ...process.env, MONGO_URI: uri, NUXT_MONGO_URI: uri, MONGODB_URI: uri,
      OMF_INTAKE_SELLER_PASS_MS: String(passMs), OMF_INTAKE_AUCTION_ORIGIN: 'http://127.0.0.1:9',
      JWT_SECRET: secret, NODE_ENV: 'production', OMF_DATA_DIR: directory, OMF_SYNC_SCHEDULE_MS: '0',
      HOST: '127.0.0.1', NITRO_HOST: '127.0.0.1', PORT: String(port), NITRO_PORT: String(port), BASE_URL: origin }
    for (const key of ['SLACK_BOT_TOKEN', 'SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'OMF_GMAIL_CLIENT_ID', 'OMF_GMAIL_CLIENT_SECRET']) env[key] = ''
    server = spawn(process.execPath, ['.output/server/index.mjs'], { cwd: appRoot, env, windowsHide: true, stdio: 'ignore' })
    closed = once(server, 'exit')
    let healthy = false
    for (let i = 0; i < 300 && !healthy; i++) {
      if (server.exitCode !== null) throw Error('Built server exited at startup')
      const health = await fetch(origin + '/api/health', { signal: AbortSignal.timeout(1000) }).then(r => r.json()).catch(() => null)
      if (health?.database?.connected) { assert.equal(health.database.name, dbName); healthy = true }
      else await pause(200)
    }
    assert.ok(healthy, 'owned built app connected to throwaway database')
    await mongoose.connect(uri)
    const col = name => mongoose.connection.db.collection(name)
    const rows = col('financeintakelookups'), accounts = col('financeintakelookupaccounts')
    const evidence = col('financeintakelookupevidence'), known = col('financeknownnumbers')
    const orders = col('financeintakerecords'), loads = col('financecustomerlistloads'), listRows = col('financecustomerlistrows')
    const person = async name => {
      const _id = freshId(), email = name + '@example.invalid'
      await col('users').insertOne({ _id, name, email, isActive: true, isEmailVerified: true, sessionVersion: 0, twoFactorEnabled: false })
      return { _id, email, token: jwt.sign({ userId: String(_id), email, sv: 0 }, secret, { expiresIn: '3h' }) }
    }
    const call = async (route, token, body, method = body === undefined ? 'GET' : 'POST') => {
      const r = await fetch(origin + '/api/' + route, { method,
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(30000) })
      return { status: r.status, data: await r.json() }
    }
    const ok = async (...args) => {
      const r = await call(...args)
      assert.equal(r.status, 200, args[0] + ' HTTP ' + r.status)
      return r.data
    }
    async function pair(user, suffix) {
      const card = await ok('finance/accounts', user.token, { name: 'Synthetic card ' + suffix,
        primaryCard: suffix, cardIdentifiers: [suffix], otpRecipient: user.email, otpMailbox: 'test-box@example.invalid' })
      const agent = await ok('finance-chat/agents', user.token, { accountIds: [card.account._id], researchEnabled: true, workspaceEnabled: true })
      await ok('finance-research/worker/status', agent.token, { intakeResearch: true, ntaConfigured: false,
        settingsUrl: 'http://127.0.0.1:12345/setup/' + 'a'.repeat(64) })
      return agent
    }
    const owner = await person('known-worker')
    const worker = await pair(owner, '11111')
    const operator = { key: 'worker', ownerId: owner._id }
    const membership = user => ({ key: 'account:' + user._id, ownerId: user._id })
    const intake = 'finance-research/worker/intake/'
    const claim = async () => (await ok(intake + 'claim', worker.token, {})).job
    const post = (job, body) => call(intake + job.id + '/result', worker.token, { lease: job.lease, ...body })
    const row = id => rows.findOne({ _id: new mongoose.Types.ObjectId(String(id)) })
    const isTaxJob = job => job.context.merchantUrl.startsWith('https://www.invoice-kohyo.nta.go.jp/')
    // Claim the named lookup. Tax-office page jobs that come first are answered with their page.
    async function claimRow(id) {
      for (let i = 0; i < 12; i++) {
        const job = await claim()
        assert.ok(job, 'no waiting job while expecting lookup ' + id)
        if (job.id === String(id)) return job
        assert.ok(isTaxJob(job), 'claim returned another lookup: ' + job.context.merchantUrl)
        const value = 'T' + new URL(job.context.merchantUrl).searchParams.get('selRegNo')
        assert.equal((await post(job, { sources: [...job.sources, taxCapture(value)], report: answer(job, { company: '', kind: '' }).report })).status, 200)
      }
      assert.fail('lookup ' + id + ' was never offered')
    }
    // Every waiting job that is not a tax-office page read. None may exist for an answered site.
    async function searchJobs() {
      const found = []
      for (let job = await claim(); job; job = await claim()) {
        if (isTaxJob(job)) {
          const value = 'T' + new URL(job.context.merchantUrl).searchParams.get('selRegNo')
          await post(job, { sources: [...job.sources, taxCapture(value)], report: answer(job, { company: '', kind: '' }).report })
        } else found.push(job.context.merchantUrl)
      }
      return found
    }
    let east, west
    async function check(n, fn) {
      if (process.env.OMF_KNOWN_CHECK && !process.env.OMF_KNOWN_CHECK.split(',').includes(String(n))) return
      try {
        for (const c of [rows, evidence, accounts, known, loads, listRows]) await c.deleteMany({})
        east = await person('east-' + n)
        west = await person('west-' + n)
        await accounts.insertMany([operator, membership(east), membership(west)].map(doc => ({ ...doc })))
        await fn()
        console.log('PASS known:' + n)
      } catch (error) {
        failed.push(n)
        console.log('FAIL known:' + n + ' ' + String(error.message).split('\n')[0])
      }
    }
    const passes = (count = 2) => pause(count * passMs + 300)
    const recordPath = id => 'finance-intake/records/' + id
    const create = (user, address, values = {}) => ok('finance-intake/records', user.token,
      { values: { description: 'Invented order', merchantUrl: address, ...values }, extra: {} })
    const detail = (user, record) => ok(recordPath(record.id) + '/seller', user.token)
    const list = user => ok('finance-intake/records', user.token)
    const lookup = (user, host) => rows.findOne({ ownerId: user._id, type: 'website', host })
    const website = (user, host) => until('pass wrote no website row for ' + host, () => lookup(user, host))
    const searches = user => rows.countDocuments({ ownerId: user._id, type: { $in: ['website', 'seller'] } })
    const sellers = (user, host) => rows.countDocuments({ ownerId: user._id, type: 'seller', host })
    const entry = (host, pool = 'confirmed', type = 'website') => known.findOne({ host, pool, type })
    async function importShop(user, label, items) {
      const file = await fetch(origin + '/api/finance-intake/files?name=invented-' + label + '.xls', { method: 'POST',
        headers: { authorization: 'Bearer ' + user.token, 'content-type': 'application/vnd.ms-excel' }, body: shopFile(label, items) })
      assert.equal(file.status, 200, 'upload shop order list')
      const upload = await file.json()
      const fileRoute = 'finance-intake/files/' + upload.document.id
      const sheet = await ok(fileRoute + '/sheet', user.token)
      const done = await ok(fileRoute + '/import', user.token, { sheet: sheet.sheet, headerRow: 1, mapping: sheet.mapping,
        extras: sheet.extras, defaults: { service: 'Invented service', account: '', currency: 'JPY' } })
      assert.equal(done.batch.counts.new, items.length, 'imported orders of ' + label)
    }
    async function loadList(user, entries) {
      const r = await fetch(origin + '/api/finance-intake/customer-list?name=invented.xlsx', { method: 'POST',
        headers: { authorization: 'Bearer ' + user.token,
          'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }, body: listFile(entries) })
      assert.equal(r.status, 200, 'customer list load HTTP ' + r.status)
    }
    async function finishSite(user, host, options) {
      const job = await claimRow((await website(user, host))._id)
      assert.equal((await post(job, answer(job, options))).status, 200, 'deliver website result for ' + host)
    }
    const yesterday = () => new Date(Math.floor((Date.now() + 9 * 3600000) / 86400000) * 86400000 - 9 * 3600000 - 1)
    const age = id => rows.updateOne({ _id: id }, { $set: { finishedAt: yesterday() } })
    // The retry rule waits 12 hours after a failure. `due` is 13 hours back and before today's JST day, so that
    // no check depends on the hour it runs at; a failure `hoursAgo(11)` is not due yet.
    const due = () => new Date(Math.min(Date.now() - 13 * 3600000, +yesterday()))
    const hoursAgo = hours => new Date(Date.now() - hours * 3600000)
    const finishedAt = (id, at) => rows.updateOne({ _id: id }, { $set: { finishedAt: at } })
    // The customer's own correction and re-read go through Navi's action, as on the order page.
    // A customer has one conversation at a time: `block` and `target` choose the seller block, or another order of theirs.
    async function customerConversation(user, record, suffix) {
      const agent = await pair(user, suffix)
      await ok('finance-chat/worker/heartbeat', agent.token, {})
      const view = await ok('finance-chat/workspace', user.token)
      await ok('finance-chat/workspace', user.token, { requestId: crypto.randomUUID(), chatRevision: view.conversation?.revision || 0,
        text: 'この受付の購入サイトを指示どおり訂正してください。', context: { page: 'intake', recordId: record.id } })
      const { job } = await ok('finance-chat/worker/workspace-claim', agent.token, {})
      let slot = 1
      return async (changes, block = 'website', target = record) => {
        const act = (name, args) => call('finance-chat/worker/workspace/' + job.id + '/actions', agent.token, { lease: job.lease, name, args, slot: slot++ })
        const order = target === record ? {} : { recordId: target.id }
        const read = (await act('get_intake_record', order)).data.result
        const party = block === 'website' ? read.website : read.sellers[0]
        const result = await act('correct_intake_party', { ...order, block, lookupKey: party.lookupKey, revision: party.revision, ...changes })
        assert.equal(result.data.receipt?.state, 'done', 'customer ' + changes.change + ' on the ' + block + ' block')
      }
    }

    await check(1, async () => {
      const host = 'pdf1.example.invalid', pdfUrl = 'https://' + host + '/docs/invoice.pdf'
      const rec = await create(east, 'https://' + host + '/items/1')
      const site = await website(east, host)
      const { ResearchWorker } = process.env.OMF_KNOWN_WORKER_FILE
        ? await import(pathToFileURL(path.resolve(process.env.OMF_KNOWN_WORKER_FILE)).href) : await workerModule('worker.mjs')
      const { ResearchTools } = await workerModule('tools.mjs')
      const posts = []
      class ObservedWorker extends ResearchWorker {
        async api(route, body) {
          try { const result = await super.api(route, body); posts.push([route, 200]); return result }
          catch (error) { posts.push([route, Number(error.message.split(' ').at(-1))]); throw error }
        }
      }
      const config = { baseUrl: origin, token: worker.token, inferenceDirectory: directory }
      // The public reader is the only stub: the shop's company page and its PDF are invented bytes.
      const get = async url => url === pdfUrl ? { bytes: Buffer.from('%PDF-1.4\ninvented'), mimeType: 'application/pdf', url }
        : { bytes: Buffer.from('<title>架空商店</title><p>' + legalName + ' 直営の店です。</p>'), mimeType: 'text/html', url }
      const extract = async () => ({ pages: [{ page: 1, text: '登録番号 ' + number }], records: [] })
      const simulated = new ObservedWorker(config, directory, { log() {}, async invokeInterpreter(cli, args, options) {
        const file = options.env.OMF_RESEARCH_JOB_FILE
        const tools = new ResearchTools(config, JSON.parse(await fsp.readFile(file, 'utf8')), path.dirname(file), { get, extract })
        const page = await tools.call('read_page', { url: 'https://' + host + '/company' })
        const pdf = await tools.call('read_page', { url: pdfUrl })
        return JSON.stringify({ structured_output: { summary: secretSummary, question: '',
          findings: [{ field: 'companyInfo', basis: 'reasoned', valueJson: JSON.stringify('自社販売'), reason: '掲載されている説明',
            citations: [{ sourceId: page.id, quote: '直営の店です。' }] }],
          supplier: { shopName: '架空商店', legalName, invoiceNumber: number,
            citations: [{ sourceId: page.id, quote: legalName }, { sourceId: pdf.id, quote: number }] } } })
      } })
      assert.equal(await simulated.cycle(), true, 'worker claimed the lookup')
      assert.deepEqual(posts.filter(([route]) => route.endsWith('/result')), [['intake/' + site._id + '/result', 200]],
        'the real worker answer citing the public PDF was refused')
      const done = await row(site._id)
      assert.deepEqual([done.state, done.failure, done.kind, done.shown.number], ['ready', '', '自社販売', number])
      const block = (await detail(east, rec)).website
      assert.deepEqual([block.company, block.number], [legalName, number])
      assert.ok(block.sources.includes(pdfUrl), 'the PDF address is shown')
      const kept = await evidence.findOne({ lookupId: site._id })
      assert.ok(kept.sources.some(s => s.kind === 'document' && s.url === pdfUrl), 'the public PDF is kept as evidence')
      const saved = await entry(host)
      assert.deepEqual([saved?.company, saved?.number, saved?.kind], [legalName, number, '自社販売'], 'confirmed entry written')
      assert.ok(saved.sources.includes(pdfUrl))
    })

    await check(2, async () => {
      for (const [label, change] of [['plain', { pdf: 'unmarked' }], ['no-address', { pdf: 'marked', strip: true }]]) {
        const host = 'private2-' + label + '.example.invalid'
        await create(east, 'https://' + host + '/items/1')
        const job = await claimRow((await website(east, host))._id)
        const result = answer(job, change)
        // A mark alone is not enough: a document without a public https address stays private.
        if (change.strip) result.sources.find(s => s.kind === 'document').url = ''
        assert.equal((await post(job, result)).status, 400, label + ' document accepted')
        const r = await lookup(east, host)
        assert.deepEqual([r.state, r.failure], ['failed', 'non_public_source'], label + ' document accepted')
        assert.equal(await entry(host), null)
      }
      const host = 'private2-mail.example.invalid'
      await create(east, 'https://' + host + '/items/1')
      const job = await claimRow((await website(east, host))._id)
      const result = answer(job, { pdf: 'marked' })
      Object.assign(result.sources.find(s => s.kind === 'document'), { kind: 'mail' })
      assert.equal((await post(job, result)).status, 400, 'marked mail accepted')
      assert.equal(await evidence.countDocuments(), 0)
    })

    await check(3, async () => {
      const host = 'own3.example.invalid'
      await importShop(east, 'own3', Array.from({ length: 10 }, (_, i) => ['https://' + host + '/items/' + i, 'Invented shop']))
      const job = await claimRow((await website(east, host))._id)
      assert.equal((await post(job, answer(job, { pdf: 'marked' }))).status, 200, 'answer citing the public PDF was refused')
      await passes(3)
      assert.equal(await rows.countDocuments({ ownerId: east._id, type: 'website' }), 1, 'one website row')
      assert.equal(await sellers(east, host), 0, 'own-goods site searched once per product page')
      const records = (await list(east)).records
      assert.equal(records.length, 10)
      for (const r of records) {
        assert.deepEqual([r.website.number, r.sellers[0].number, r.sellers[0].company], [number, number, legalName])
        assert.equal(r.website.pool, undefined, 'the searching account reads its own row')
      }
    })

    await check(4, async () => {
      const host = 'shared4.example.invalid', mall = 'mall4.example.invalid', item = 'https://' + mall + '/shop/item'
      const sellerCompany = '架空販売株式会社', sellerNumber = 'T1234567800044'
      const mallCompany = '架空モール株式会社', mallNumber = 'T1234567800045'
      await create(east, 'https://' + host + '/items/1')
      await finishSite(east, host)
      await create(east, item)
      await finishSite(east, mall, { kind: '出店者が販売', company: mallCompany, invoice: mallNumber })
      const sellerRow = await until('east seller row', () => rows.findOne({ ownerId: east._id, type: 'seller', identity: item }))
      const sellerJob = await claimRow(sellerRow._id)
      assert.equal((await post(sellerJob, answer(sellerJob, { kind: '事業者', company: sellerCompany, invoice: sellerNumber }))).status, 200)
      const rec = await create(west, 'https://' + host + '/items/2', { purchaseDate: '2024-01-15' })
      const bought = await create(west, item)
      await passes(3)
      assert.equal(await lookup(west, host), null, 'second account searched a site that is already known')
      assert.equal(await lookup(west, mall), null, 'second account searched a mall site that is already known')
      assert.equal(await sellers(west, mall), 0, 'second account searched a seller that is already known')
      const blocks = await detail(west, rec)
      assert.deepEqual([blocks.website.company, blocks.website.number, blocks.website.pool], [legalName, number, 'confirmed'], 'saved number shown')
      assert.ok(blocks.website.notes.some(n => savedNote.test(n)), 'note says where the number came from')
      assert.deepEqual([blocks.sellers[0].company, blocks.sellers[0].number], [legalName, number], 'own-goods site answers its seller line')
      const store = (await detail(west, bought)).sellers[0]
      assert.deepEqual([store.company, store.number, store.pool], [sellerCompany, sellerNumber, 'confirmed'], 'saved seller shown')
      const numbers = await until('second account got no number row of its own', async () => {
        const found = await rows.find({ ownerId: west._id, type: 'number' }).toArray()
        return found.length === 3 && found
      })
      assert.deepEqual(numbers.map(r => r.shown.number).sort(), [number, mallNumber, sellerNumber].sort())
      assert.deepEqual(await searchJobs(), [], 'a search was queued for a known number')
      await until('tax-office line for the saved number', async () =>
        (await detail(west, rec)).website.registryLine.includes('購入日（2024-01-15）に登録あり'))
    })

    await check(5, async () => {
      const host = 'list5.example.invalid', both = 'both5.example.invalid'
      const company = 'Invented list company', value = listNumber('500000000051'), second = listNumber('500000000052')
      await loadList(east, [siteEntry(host, company, value), siteEntry('https://' + both + '/', 'Invented shared company', second), ...filler(2)])
      await loadList(west, [siteEntry(both, 'Invented shared company', second)])
      const mine = await create(east, 'https://' + host + '/items/1')
      const theirs = await create(west, 'https://' + host + '/items/2')
      const eastBoth = await create(east, 'https://' + both + '/a'), westBoth = await create(west, 'https://' + both + '/b')
      await passes(3)
      assert.equal(await searches(east) + await searches(west), 0, 'a site the list answers was searched')
      const own = await detail(east, mine), other = await detail(west, theirs)
      for (const blocks of [own, other]) {
        assert.deepEqual([blocks.website.company, blocks.website.number, blocks.website.pool], [company, value, 'list'])
        assert.deepEqual([blocks.sellers[0].company, blocks.sellers[0].number], [company, value])
      }
      assert.ok(own.website.notes.includes(ownListNote) && !own.website.notes.includes(otherListNote), 'own list wording')
      assert.ok(other.website.notes.includes(otherListNote) && !other.website.notes.includes(ownListNote), 'another account’s list named as own')
      assert.ok(!JSON.stringify(other.customerList).includes(company), 'the list section stays the account’s own')
      assert.ok(own.customerList.text.includes(company))
      assert.ok(!own.customerList.text.includes('調査結果と'), 'a list answer compared with itself')
      for (const [user, rec] of [[east, eastBoth], [west, westBoth]]) {
        assert.ok((await detail(user, rec)).website.notes.includes(ownListNote), 'two listing accounts each read their own list')
      }
      assert.deepEqual(await searchJobs(), [])
    })

    await check(6, async () => {
      const cases = { disagree: 'disagree6.example.invalid', blank: 'blank6.example.invalid', digit: 'digit6.example.invalid', none: 'none6.example.invalid' }
      const good = listNumber('600000000061')
      await loadList(east, [siteEntry(cases.disagree, 'Invented first company', good), siteEntry(cases.disagree, 'Invented second company', listNumber('600000000062')),
        siteEntry(cases.blank, 'Invented no number company', ''), siteEntry(cases.digit, 'Invented bad digit company', 'T1' + good.slice(2)),
        siteEntry(cases.none, 'Invented unregistered company', good, '無')])
      assert.notEqual('T1' + good.slice(2), good)
      for (const host of Object.values(cases)) for (const user of [east, west]) await create(user, 'https://' + host + '/items/1')
      for (const [label, host] of Object.entries(cases)) for (const user of [east, west]) {
        const r = await until('list row (' + label + ') answered without a usable number', () => lookup(user, host))
        assert.equal(r.state, 'queued')
      }
      assert.equal(await known.countDocuments({ removed: { $ne: true } }), 0)
    })

    await check(7, async () => {
      const mall = 'mall7.example.invalid', plain = 'plain7.example.invalid'
      const company = 'Invented mall operator', value = listNumber('700000000071')
      await loadList(east, [siteEntry(mall, company, value), siteEntry(plain, 'Invented plain company', listNumber('700000000072'))])
      const first = await create(west, 'https://' + mall + '/shop-a/1', { merchant: 'Invented shop A' })
      for (const n of [1, 2]) await create(east, 'https://' + plain + '/' + n)
      await passes(3)
      assert.equal((await detail(west, first)).website.pool, 'list', 'one shop name: the list answers')
      assert.equal(await searches(west), 0)
      await create(east, 'https://' + mall + '/shop-a/1', { merchant: 'Invented shop A' })
      await create(east, 'https://' + mall + '/shop-b/2', { merchant: 'Invented shop B' })
      const site = await until('mall site with two shops was not searched', () => lookup(east, mall))
      assert.equal((await entry(mall, 'list')).shared, true, 'entry set aside')
      await until('the account that was showing the list answer got no search', () => lookup(west, mall))
      const waiting = await detail(west, first)
      assert.deepEqual([waiting.website.company, waiting.website.pool], [undefined, undefined], 'mall list entry answers every shop')
      const job = await claimRow(site._id)
      assert.equal((await post(job, answer(job, { kind: '出店者が販売', company, invoice: '' }))).status, 200)
      await until('one seller search per item of the mall', async () => await sellers(east, mall) === 2)
      assert.equal(await lookup(east, plain), null, 'blank shop names: the list answer stands')
      const stood = (await list(east)).records.filter(r => r.values.merchantUrl.includes(plain))
      assert.equal(stood.length, 2)
      assert.ok(stood.every(r => r.website.pool === 'list' && r.website.company === 'Invented plain company'))
    })

    await check(8, async () => {
      for (const [label, host, kindHost, expected] of [
        ['parent', 'shop.mall8a.example.invalid', 'mall8a.example.invalid', '出店者が販売'],
        ['child', 'mall8b.example.invalid', 'help.mall8b.example.invalid', '出店者が販売'],
        ['www', 'shop.mall8c.example.invalid', 'www.mall8c.example.invalid', '出店者が販売'],
        ['another shop', 'shop.mall8d.example.invalid', 'other.mall8d.example.invalid', ''],
        ['unrelated', 'shop8e.example.invalid', 'elsewhere8.example.invalid', '']
      ]) {
        await create(east, 'https://' + host + '/items/1')
        await finishSite(east, host, { kind: '出店者が販売', kindHost, invoice: '' })
        assert.equal((await lookup(east, host)).kind || '', expected, 'kind quoted from the ' + label + ' host')
      }
    })

    await check(9, async () => {
      const host = 'failed9.example.invalid', kindless = 'kindless9.example.invalid'
      await importShop(east, 'failed9', Array.from({ length: 10 }, (_, i) => ['https://' + host + '/items/' + i, 'Invented shop']))
      const site = await website(east, host)
      const fail = async () => {
        const job = await claimRow(site._id)
        assert.equal((await post(job, { sources: job.sources, report: answer(job, { company: '', kind: '' }).report })).status, 200)
        assert.equal((await row(site._id)).failure, 'page_unreadable')
      }
      await fail()
      await passes(3)
      assert.equal(await sellers(east, host), 0, 'failed site searched once per product page')
      const line = (await list(east)).records[0].sellers[0]
      assert.ok(line.text.includes('調査できませんでした（ページを読めませんでした）'), 'failure shown on the seller line')
      // A failed site is tried again 12 hours after each failure, three times, then stays failed.
      for (const n of [1, 2, 3]) {
        await finishedAt(site._id, due())
        await until('failed site not retried 12 hours later: retry ' + n, async () => (await row(site._id)).state === 'queued')
        await fail()
      }
      await finishedAt(site._id, due())
      await passes(3)
      assert.equal((await row(site._id)).state, 'failed', 'failed lookup retried more than three times')
      assert.equal(await sellers(east, host), 0)

      const rec = await create(east, 'https://' + kindless + '/items/1')
      await finishSite(east, kindless, { kind: '' })
      const found = await lookup(east, kindless)
      assert.equal((await entry(kindless)).kind || '', '')
      const before = (await detail(east, rec)).sellers[0]
      assert.ok(before.text.includes(noKind) && before.text.includes(retryNote), 'site without a kind named on the seller line')
      await passes(2)
      assert.equal(await sellers(east, kindless), 0, 'site without a kind searched per product page')
      // The tax-office page of the found number is read first, so the site row is finished again.
      assert.deepEqual(await searchJobs(), [])
      await until('site without a kind did not finish', async () => (await row(found._id)).state === 'ready')
      await age(found._id)
      await until('site without a kind not retried', async () => {
        const r = await row(found._id)
        return r.state === 'queued' && r.siteRetried === true && !r.taxJobNumber
      })
      await passes(3)
      assert.equal((await row(found._id))?.state, 'queued', 'the retry of a site without a kind was withdrawn')
      const job = await claimRow(found._id)
      assert.equal((await post(job, answer(job))).status, 200)
      assert.equal((await entry(kindless)).kind, '自社販売')
      assert.equal((await detail(east, rec)).sellers[0].company, legalName)
    })

    await check(10, async () => {
      const host = 'both10.example.invalid', other = listNumber('100000000101')
      const mine = await create(east, 'https://' + host + '/items/1')
      await finishSite(east, host)
      await loadList(east, [siteEntry(host, 'Invented list company', other)])
      const theirs = await create(west, 'https://' + host + '/items/2')
      await passes(3)
      assert.equal(await lookup(west, host), null)
      const own = await detail(east, mine), second = await detail(west, theirs)
      assert.deepEqual([own.website.number, own.website.pool], [number, undefined], 'the lookup’s number shown to its account')
      assert.deepEqual([second.website.number, second.website.pool], [number, 'confirmed'], 'found lookup outranks the list')
      assert.ok(own.customerList.text.includes('調査結果と登録番号が異なります'), 'list line still compared with the lookup')
    })

    await check(11, async () => {
      const host = 'reread11.example.invalid'
      const orders = new Map([[east, await create(east, 'https://' + host + '/items/1')], [west, await create(west, 'https://' + host + '/items/2')]])
      const waiting = new Map([[east, await website(east, host)], [west, await website(west, host)]])
      // Both accounts wait for the same site. Whichever row the worker takes first is the finder.
      const first = await claim()
      const finder = [east, west].find(user => String(waiting.get(user)._id) === first.id)
      assert.ok(finder, 'claim returned another lookup: ' + first.context.merchantUrl)
      const reader = finder === east ? west : east, site = waiting.get(finder)
      const mine = orders.get(finder), theirs = orders.get(reader)
      assert.equal((await post(first, answer(first))).status, 200)
      await until('second account’s waiting row left', async () => !await lookup(reader, host))
      const correct = await customerConversation(finder, mine, '33811')
      await correct({ change: 'reread' })
      await passes(3)
      assert.equal((await row(site._id)).state, 'queued', 'the customer’s re-read was withdrawn')
      const failing = await claimRow(site._id)
      assert.equal((await post(failing, { failed: true, diagnostic: { code: 'output_invalid' } })).status, 200)
      for (const [user, rec] of [[finder, mine], [reader, theirs]]) {
        const block = (await detail(user, rec)).website
        assert.deepEqual([block.number, block.pool], [number, 'confirmed'], 'saved number dropped when a re-read failed')
      }
      await correct({ change: 'reread' })
      const again = await claimRow(site._id)
      assert.equal((await post(again, { sources: answer(again).sources, report: answer(again, { company: '', kind: '' }).report })).status, 200)
      assert.equal((await entry(host)).removed, true, 'entry marked removed')
      assert.ok((await detail(finder, mine)).website.text.includes('運営会社は見つかりませんでした'))
      const search = await until('the account that was showing the removed number got no search', () => lookup(reader, host))
      assert.equal(search.state, 'queued')
      assert.equal((await detail(reader, theirs)).website.pool, undefined)
    })

    await check(12, async () => {
      const third = await person('third-12')
      await accounts.insertOne(membership(third))
      const host = 'queue12.example.invalid', users = [east, west, third]
      for (const [i, user] of users.entries()) await create(user, 'https://' + host + '/items/' + i)
      const waiting = []
      for (const user of users) waiting.push(await website(user, host))
      const working = await claim(), finishing = await claim()
      const left = waiting.find(r => ![working.id, finishing.id].includes(String(r._id)))
      assert.equal((await post(finishing, answer(finishing))).status, 200)
      await until('queued row whose answer is stored stayed in the queue', async () => !await row(left._id))
      await passes(2)
      const held = await row(working.id)
      assert.deepEqual([held?.state, held?.lease], ['working', working.lease], 'working row withdrawn')
      assert.equal((await post(working, answer(working))).status, 200)
      assert.deepEqual(await searchJobs(), [])

      const mall = 'mall12.example.invalid'
      await create(east, 'https://' + mall + '/shop-a/1')
      for (const n of [1, 2]) await create(west, 'https://' + mall + '/shop-b/' + n)
      const sites = [await website(east, mall), await website(west, mall)]
      const job = await claim()
      assert.ok(sites.some(r => String(r._id) === job.id))
      assert.equal((await post(job, answer(job, { kind: '出店者が販売' }))).status, 200)
      const other = sites.find(r => String(r._id) !== job.id)
      await until('second account’s mall row stayed queued', async () => !await row(other._id))
      await until('store-answered mall site gave the second account no seller searches', async () =>
        await sellers(east, mall) === 1 && await sellers(west, mall) === 2)
      assert.equal(await rows.countDocuments({ type: 'website', host: mall }), 1)
    })

    await check(13, async () => {
      const host = 'gone13.example.invalid', value = listNumber('130000000131')
      await loadList(east, [siteEntry(host, 'Invented list company', value), ...filler(3)])
      const mine = await create(east, 'https://' + host + '/items/1'), theirs = await create(west, 'https://' + host + '/items/2')
      await passes(3)
      assert.equal(await searches(east) + await searches(west), 0)
      assert.equal((await detail(west, theirs)).website.pool, 'list')
      const stamp = (await accounts.findOne(membership(west))).knownListStamp
      assert.ok(stamp, 'list stamp kept on the account')
      await loadList(east, filler(4))
      for (const user of [east, west]) await until('list reloaded without the host: no search queued', () => lookup(user, host))
      assert.notEqual((await accounts.findOne(membership(west))).knownListStamp, stamp)
      for (const [user, rec] of [[east, mine], [west, theirs]]) {
        const block = (await detail(user, rec)).website
        assert.deepEqual([block.pool, block.company], [undefined, undefined], 'stale list entry answers')
      }
    })

    await check(14, async () => {
      const host = 'private14.example.invalid', listed = 'listed14.example.invalid'
      const correction = '架空訂正会社', statement = 'Invented private statement'
      const mine = await create(east, 'https://' + host + '/items/east-order')
      await finishSite(east, host)
      const site = await lookup(east, host)
      await loadList(east, [siteEntry(listed, 'Invented list company', listNumber('140000000141')),
        ['Invented statement company', '', '無', statement, '', '', '']])
      const correct = await customerConversation(east, mine, '33814')
      await correct({ change: 'company', company: correction })
      assert.equal((await detail(east, mine)).website.company, correction)
      const records = [await create(west, 'https://' + host + '/items/1'), await create(west, 'https://' + listed + '/items/2')]
      await passes(3)
      const responses = [await list(west), ...await Promise.all(records.map(rec => detail(west, rec)))]
      const seen = JSON.stringify(responses)
      assert.ok(seen.includes(legalName) && seen.includes('Invented list company'), 'stored answers reach the second account')
      const load = await loads.findOne({ ownerId: east._id })
      for (const [label, secret] of [['correction', correction], ['report summary', secretSummary], ['evidence', evidenceMarker],
        ['order', 'east-order'], ['order id', mine.id], ['list row', statement], ['account id', String(east._id)],
        ['lookup id', String(site._id)], ['load id', String(load._id)]]) {
        assert.ok(!seen.includes(secret), 'the first account’s ' + label + ' reached the second account')
      }
      assert.doesNotMatch(seen, /"(lookupId|loadIds|sourceRow)"/, 'trace field reached the second account')
      const stored = await known.find({}).toArray()
      assert.equal(stored.length, 2)
      assert.ok(!JSON.stringify(stored).includes(String(east._id)) && stored.every(e => !('ownerId' in e)), 'the store holds an account id')
      assert.ok(!JSON.stringify(stored).includes(correction), 'a customer correction was saved to the store')
    })

    await check(15, async () => {
      const host = 'paid15.example.invalid', statement = 'Invented statement fifteen'
      const paid = 'Invented paid company', listed = 'Invented list company'
      await loadList(east, [siteEntry(host, listed, listNumber('150000000151')), [paid, listNumber('150000000152'), 'T', statement, '', '', '']])
      const rec = await create(east, 'https://' + host + '/items/1')
      await col('financepayments').insertOne({ ownerId: east._id, paymentKey: 'invented-card-15', kind: 'card', source: { accountId: String(freshId()) },
        description: statement, date: '2024-01-15', amount: 31, revision: 1, updatedAt: new Date(),
        allocations: [{ status: 'linked', target: { kind: 'intake', recordId: rec.id } }] })
      await passes(3)
      const blocks = await detail(east, rec)
      assert.deepEqual([blocks.website.company, blocks.website.pool], [listed, 'list'])
      assert.deepEqual([blocks.customerList.lines[0].source, blocks.customerList.lines[0].company], ['confirmed', paid],
        'a pool answer outranked the matched payment in the list section')
      assert.ok(blocks.customerList.lines.some(l => l.source === 'delivery' && l.company === listed))
      assert.equal(await searches(east), 0)
    })

    // Checks 17 to 19: the tax office's page prints the number with a space between its characters.
    // A seller's company is quoted from its item page and its number only from that page's spaced line.
    const sellerCompany = '架空販売株式会社'
    const spaced = value => [...value].join(' ')
    // The tax office's page for `value`, whose 登録番号 line prints `line`.
    function taxPage(value, line) {
      const text = ['登録番号で検索', sellerCompany + 'の情報', '最新情報', '登録番号', line, '氏名又は名称', sellerCompany,
        '登録年月日', '令和5年10月1日', '本店又は主たる事務所の所在地', '架空市', '最終更新年月日', '令和6年1月1日', '履歴情報'].join('\n')
      return { ...captured(taxUrl(value), text, 's9'), capturedAt: '2024-01-30T16:00:00Z' }
    }
    // line: what the captured page prints; quote: what the answer cites; claimed: the number the answer gives.
    function spacedAnswer(job, value, { line = spaced(value), quote = line, claimed = value, cite = true } = {}) {
      const page = captured(job.context.merchantUrl, sellerCompany + ' が販売します。 事業者の店です。', 's1')
      const tax = taxPage(value, line)
      return { sources: [...job.sources, page, tax], report: { summary: secretSummary, question: '',
        findings: [{ field: 'companyInfo', basis: 'reasoned', valueJson: JSON.stringify('事業者'), reason: '掲載されている説明',
          citations: [{ sourceId: page.id, quote: '事業者の店です。' }] }],
        supplier: { shopName: '架空売店', legalName: sellerCompany, invoiceNumber: claimed,
          citations: [{ sourceId: page.id, quote: sellerCompany }, { sourceId: tax.id, quote: cite ? quote : '登録番号' }] } } }
    }
    // A mall site whose shops sell for themselves: every item address on it gets one seller lookup.
    async function mallSite(host) {
      const first = await create(east, 'https://' + host + '/shop/0', { purchaseDate: '2024-01-15' })
      await finishSite(east, host, { kind: '出店者が販売', company: '架空モール株式会社', invoice: '' })
      let next = 0
      return async () => {
        const item = 'https://' + host + '/shop/' + next
        const rec = next++ ? await create(east, item, { purchaseDate: '2024-01-15' }) : first
        const seller = await until('pass wrote no seller row for ' + item, () => rows.findOne({ ownerId: east._id, type: 'seller', identity: item }))
        return { item, rec, id: seller._id }
      }
    }
    const jobFolders = async () => fsp.readdir(path.join(directory, 'jobs')).catch(() => [])
    // The real worker class takes the next lookup. Its first interpreter call answers; any later call is
    // the worker's own correction step, answered by `repair` or else by citing the same quotes again.
    async function workCycle(makeAnswer, repair) {
      const { ResearchWorker } = process.env.OMF_KNOWN_WORKER_FILE
        ? await import(pathToFileURL(path.resolve(process.env.OMF_KNOWN_WORKER_FILE)).href) : await workerModule('worker.mjs')
      const posts = [], corrections = []
      let calls = 0
      class ObservedWorker extends ResearchWorker {
        async api(route, body) {
          const post = { route, failed: body?.failed === true }
          try { const result = await super.api(route, body); posts.push({ ...post, status: 200 }); return result }
          catch (error) { posts.push({ ...post, status: Number(error.message.split(' ').at(-1)) }); throw error }
        }
      }
      const before = new Set(await jobFolders())
      const simulated = new ObservedWorker({ baseUrl: origin, token: worker.token, inferenceDirectory: directory }, directory, { log() {},
        async invokeInterpreter(cli, args, options, payload) {
          if (++calls > 1) {
            corrections.push(payload)
            if (repair) return JSON.stringify({ structured_output: repair(payload) })
            const report = payload.report
            return JSON.stringify({ structured_output: !payload.evidenceIssues ? report : { summary: report.summary, question: report.question,
              findings: report.findings.map(f => ({ field: f.field, action: 'keep', reason: f.reason })), supplierAction: 'keep',
              repairs: payload.evidenceIssues.map(issue => ({ target: issue.target,
                citations: (issue.target === 'supplier' ? report.supplier : report.findings.find(f => f.field === issue.target)).citations })) } })
          }
          const file = options.env.OMF_RESEARCH_JOB_FILE
          const { sources, report } = makeAnswer(JSON.parse(await fsp.readFile(file, 'utf8')))
          await fsp.writeFile(path.join(path.dirname(file), 'evidence.json'), JSON.stringify({ sources }))
          return JSON.stringify({ structured_output: report })
        } })
      assert.equal(await simulated.cycle(), true, 'worker claimed a lookup')
      const folders = (await jobFolders()).filter(name => !before.has(name))
      assert.equal(folders.length, 1, 'one job folder per worker cycle')
      const folder = path.join(directory, 'jobs', folders[0])
      // The worker's notes on the page reads it set aside, or null when it wrote none.
      const notes = () => fsp.readFile(path.join(folder, 'skipped-sources.json'), 'utf8').then(JSON.parse, () => null)
      return { results: posts.filter(p => p.route.endsWith('/result')), calls, corrections, notes, files: await fsp.readdir(folder) }
    }

    await check(17, async () => {
      const host = 'mall17.example.invalid', value = 'T1234567800017'
      const { item, rec, id } = await (await mallSite(host))()
      const job = await claimRow(id)
      assert.equal((await post(job, spacedAnswer(job, value))).status, 200, 'spaced number proof refused')
      const done = await row(id)
      assert.deepEqual([done.state, done.failure, done.kind, done.shown.company], ['ready', '', '事業者', sellerCompany])
      assert.equal(done.shown.number, value, 'number missing from the spaced proof')
      const block = (await detail(east, rec)).sellers[0]
      assert.deepEqual([block.company, block.number, block.sources], [sellerCompany, value, [item]], 'number shown on the order')
      const saved = await entry(host, 'confirmed', 'seller')
      assert.deepEqual([saved?.identity, saved?.company, saved?.number], [item, sellerCompany, value], 'confirmed entry written')
      await until('tax-office line of the spaced number was not read', async () =>
        (await detail(east, rec)).sellers[0].registryLine.includes('購入日（2024-01-15）に登録あり'))
      assert.deepEqual(await searchJobs(), [], 'the captured tax-office page was asked for again')
    })

    await check(18, async () => {
      const host = 'mall18.example.invalid', value = 'T1234567800018'
      const { rec, id } = await (await mallSite(host))()
      const run = await workCycle(job => spacedAnswer(job, value))
      assert.deepEqual(run.results, [{ route: 'intake/' + id + '/result', failed: false, status: 200 }], 'the worker did not post the spaced proof as a result')
      assert.equal(run.calls, 1, 'the worker spent a correction call on a spaced number')
      assert.ok(run.files.includes('completed.json') && !run.files.includes('failure.json') && !run.files.includes('repair.json'),
        'worker job files: ' + run.files.join(', '))
      const done = await row(id)
      assert.deepEqual([done.state, done.shown.company, done.shown.number], ['ready', sellerCompany, value])
      assert.equal((await detail(east, rec)).sellers[0].number, value)
    })

    await check(19, async () => {
      const host = 'mall19.example.invalid', value = 'T1234567800019', other = 'T1234567800018'
      const digits = value.slice(1)
      const refused = [
        ['one digit different', { line: spaced(other) }],
        ['number in no quote', { cite: false }],
        ['14th digit', { line: spaced(value) + ' 9' }],
        ['line break between digits', { line: 'T 1 2 3 4 5 6 7\n' + spaced(digits.slice(7)) }],
        ['hyphens between digits', { line: 'T' + digits.match(/.{1,4}/g).join('-') }],
        ['replacement character between digits', { line: value.slice(0, 7) + '�' + value.slice(7) }],
        ['answer written with spaces', { claimed: spaced(value) }],
        ['answer with a small t', { line: 't' + digits, claimed: 't' + digits }],
        ['quote not on the captured page', { line: spaced(other), quote: spaced(value) }]
      ]
      const next = await mallSite(host)
      for (const [label, options] of refused) {
        const { rec, id } = await next()
        const job = await claimRow(id)
        assert.equal((await post(job, spacedAnswer(job, value, options))).status, 400, label + ' accepted by the server')
        const done = await row(id)
        assert.deepEqual([done.state, done.failure, done.shown?.number], ['failed', 'result_refused', undefined], label + ' accepted by the server')
        assert.equal((await detail(east, rec)).sellers[0].number, undefined, label + ' shown on the order')
      }
      for (const [label, options] of refused) {
        const { id } = await next()
        const run = await workCycle(job => spacedAnswer(job, value, options))
        assert.ok(run.results.length && run.results.every(p => p.route === 'intake/' + id + '/result' && p.failed),
          label + ' posted by the worker as a result')
        assert.ok(run.files.includes('failure.json') && !run.files.includes('completed.json'), label + ' worker job files: ' + run.files.join(', '))
        assert.deepEqual([(await row(id)).state, (await row(id)).failure], ['failed', 'output_invalid'], label + ' accepted from the worker')
      }
      assert.equal(await known.countDocuments({ type: 'seller' }), 0, 'a refused number was saved')
    })

    // Checks 21 to 27: a failed lookup is tried again by itself, 12 hours after each failure and three
    // times in all; never while the store of known numbers answers it, and for one account at a time.
    const blank = () => ({ summary: secretSummary, question: '', findings: [], supplier: null })
    // The worker found no company and read no page of the shop itself: the lookup fails as page_unreadable.
    async function unread(id) {
      const job = await claimRow(id)
      assert.equal((await post(job, { sources: job.sources, report: blank() })).status, 200)
      const failedRow = await row(id)
      assert.deepEqual([failedRow.state, failedRow.failure], ['failed', 'page_unreadable'])
    }
    const queued = (id, message) => until(message, async () => {
      const r = await row(id)
      return r.state === 'queued' && r
    })
    const stateOf = async id => {
      const r = await row(id)
      return [r.state, r.retries]
    }

    await check(21, async () => {
      const host = 'slow21.example.invalid', mall = 'mall21.example.invalid'
      await create(east, 'https://' + host + '/items/1')
      const site = await website(east, host)
      await unread(site._id)
      const { id: seller } = await (await mallSite(mall))()
      await unread(seller)
      const failures = [['site', site._id], ['seller', seller]]
      for (const [, id] of failures) await finishedAt(id, hoursAgo(11))
      await passes(3)
      for (const [label, id] of failures) assert.deepEqual(await stateOf(id), ['failed', undefined], 'a failed ' + label + ' was retried after 11 hours')
      for (const [, id] of failures) await finishedAt(id, due())
      for (const [label, id] of failures) {
        const r = await queued(id, 'a failed ' + label + ' was not retried after 13 hours')
        assert.deepEqual([r.retries, r.repeat, r.attempts], [1, true, 0], 'the retry of a failed ' + label)
      }
    })

    await check(22, async () => {
      const host = 'gone22.example.invalid'
      const rec = await create(east, 'https://' + host + '/items/1')
      const site = await website(east, host)
      await unread(site._id)
      const promised = async () => (await detail(east, rec)).website.notes.includes(retryNote)
      assert.equal(await promised(), true, 'no retry promised on a failed line with tries left')
      for (const n of [1, 2, 3]) {
        await finishedAt(site._id, due())
        assert.equal((await queued(site._id, 'retry ' + n + ' of a failed site was not queued')).retries, n, 'count of retry ' + n)
        await unread(site._id)
        assert.equal(await promised(), n < 3, n < 3 ? 'no retry promised after failed retry ' + n : 'a retry is still promised after the third failed retry')
      }
      // However old the failure, also past a JST day: the three tries are used up.
      for (const at of [due(), new Date(0)]) {
        await finishedAt(site._id, at)
        await passes(3)
        assert.deepEqual(await stateOf(site._id), ['failed', 3], 'failed lookup retried more than three times')
      }
      const block = (await detail(east, rec)).website
      assert.ok(block.text.includes('調査できませんでした（ページを読めませんでした）') && !block.notes.includes(retryNote), 'the failure stays on the order without a promise')
    })

    await check(23, async () => {
      const host = 'back23.example.invalid'
      await create(east, 'https://' + host + '/items/1')
      const site = await website(east, host)
      await unread(site._id)
      await finishedAt(site._id, due())
      await queued(site._id, 'a failed site was not retried')
      const job = await claimRow(site._id)
      assert.equal((await post(job, answer(job))).status, 200)
      const done = await row(site._id)
      assert.deepEqual([done.state, done.failure, done.shown.number], ['ready', '', number], 'the retried site answered')
      const saved = await entry(host)
      assert.deepEqual([saved?.company, saved?.number, saved?.kind], [legalName, number, '自社販売'], 'confirmed entry written')
      const theirs = await create(west, 'https://' + host + '/items/2')
      await passes(3)
      assert.equal(await lookup(west, host), null, 'second account searched a site a retry had extracted')
      const block = (await detail(west, theirs)).website
      assert.deepEqual([block.company, block.number, block.pool], [legalName, number, 'confirmed'], 'saved number shown to the second account')
      // Extracted: however old the answer, no pass opens the site again.
      assert.deepEqual(await searchJobs(), [])
      await finishedAt(site._id, new Date(0))
      await passes(3)
      assert.deepEqual(await searchJobs(), [], 'an extracted site was searched again')
    })

    await check(24, async () => {
      const host = 'stored24.example.invalid', listed = 'listed24.example.invalid'
      const mine = await create(east, 'https://' + host + '/items/1')
      const site = await website(east, host)
      await unread(site._id)
      // Another account extracts the same site. The failed lookup is answered by the store from now on.
      await create(west, 'https://' + host + '/items/2')
      await finishSite(west, host)
      // West's row then waits for its tax-office page, which would keep the site busy. Answer that job first,
      // so that only the store stands between the failed lookup and a retry.
      await until('the extracting account’s tax-office page was not read', async () => {
        assert.deepEqual(await searchJobs(), [])
        return (await lookup(west, host)).taxPage
      })
      await finishedAt(site._id, due())
      await passes(3)
      assert.deepEqual(await stateOf(site._id), ['failed', undefined], 'a failed lookup was retried although the store answers it')
      const block = (await detail(east, mine)).website
      assert.deepEqual([block.company, block.number, block.pool], [legalName, number, 'confirmed'], 'saved number shown over the failed lookup')

      // The same with a customer list entry; once the list no longer holds the site, the failed lookup is due.
      const company = 'Invented list company', value = listNumber('240000000241')
      const other = await create(east, 'https://' + listed + '/items/1')
      const second = await website(east, listed)
      await unread(second._id)
      await loadList(west, [siteEntry(listed, company, value), ...filler(2)])
      await until('the list entry did not answer the failed site', async () => (await detail(east, other)).website.pool === 'list')
      await finishedAt(second._id, due())
      await passes(3)
      assert.deepEqual(await stateOf(second._id), ['failed', undefined], 'a failed lookup was retried although the store answers it (customer list)')
      const listedBlock = (await detail(east, other)).website
      assert.deepEqual([listedBlock.company, listedBlock.number, listedBlock.pool], [company, value, 'list'])
      await loadList(west, filler(4))
      const retried = await queued(second._id, 'a failed lookup was not retried after its stored answer was removed')
      assert.equal(retried.retries, 1)
    })

    await check(25, async () => {
      const host = 'shared25.example.invalid'
      const recs = new Map([[String(east._id), [east, await create(east, 'https://' + host + '/items/1')]],
        [String(west._id), [west, await create(west, 'https://' + host + '/items/2')]]])
      const both = [await website(east, host), await website(west, host)]
      for (let i = 0; i < 2; i++) {
        const job = await claim()
        assert.ok(job && both.some(r => String(r._id) === job.id), 'claim returned another lookup')
        assert.equal((await post(job, { sources: job.sources, report: blank() })).status, 200)
      }
      const inQueue = async () => (await rows.find({ _id: { $in: both.map(r => r._id) }, state: 'queued' }).toArray())
      assert.equal(await rows.countDocuments({ _id: { $in: both.map(r => r._id) }, state: 'failed', failure: 'page_unreadable' }), 2)
      await rows.updateMany({ _id: { $in: both.map(r => r._id) } }, { $set: { finishedAt: due() } })
      const first = await until('no account retried the failed site', async () => {
        const found = await inQueue()
        return found.length && found
      })
      // One listed account at a time: the other waits while the first is queued, working, and 12 hours after it failed again.
      await passes(3)
      assert.equal((await inQueue()).length, 1, 'two accounts retried one site together')
      const one = first[0], other = both.find(r => String(r._id) !== String(one._id))
      const waits = async when => {
        await passes(3)
        assert.deepEqual(await stateOf(other._id), ['failed', undefined], 'the other account retried the site ' + when)
      }
      const job = await claimRow(one._id)
      await waits('while the first retry was working')
      assert.equal((await post(job, { sources: job.sources, report: blank() })).status, 200)
      await waits('right after the first retry failed')
      await finishedAt(one._id, hoursAgo(11))
      await waits('11 hours after the first retry failed')
      // Both are due again. The older failure goes first, and it extracts.
      await finishedAt(other._id, new Date(+due() - 60000))
      await finishedAt(one._id, due())
      assert.equal((await queued(other._id, 'the other account was not retried once both were due')).retries, 1)
      await passes(2)
      assert.deepEqual(await stateOf(one._id), ['failed', 1], 'two accounts retried one site together (second round)')
      const winning = await claimRow(other._id)
      assert.equal((await post(winning, answer(winning))).status, 200)
      await passes(3)
      assert.deepEqual(await stateOf(one._id), ['failed', 1], 'a failed lookup was retried after another account extracted the site')
      const [user, rec] = recs.get(String(one.ownerId))
      const block = (await detail(user, rec)).website
      assert.deepEqual([block.number, block.pool], [number, 'confirmed'], 'the extracted number is shown over the failed lookup')
    })

    await check(26, async () => {
      const host = 'outage26.example.invalid', stored = 'stored26.example.invalid'
      const outage = async id => {
        const job = await claimRow(id)
        assert.equal((await post(job, { failed: true, diagnostic: { code: 'timed_out' } })).status, 200)
      }
      await create(east, 'https://' + host + '/items/1')
      const site = await website(east, host)
      await outage(site._id)
      await age(site._id)
      const again = await queued(site._id, 'an outage failure was not retried on the next JST day')
      assert.equal(again.retries, undefined, 'an outage retry was counted')
      // A second site fails in the same outage, and another account then extracts it.
      const mine = await create(east, 'https://' + stored + '/items/1')
      const answered = await website(east, stored)
      await outage(answered._id)
      await create(west, 'https://' + stored + '/items/2')
      await finishSite(west, stored)
      await age(answered._id)
      // That delivery lies between the first site's two failures: its outage rule ends, the 12-hour rule takes over.
      await outage(site._id)
      assert.equal((await row(site._id)).retryStopped, true, 'a delivery between two outages of one lookup stops its outage rule')
      await finishedAt(site._id, due())
      assert.equal((await queued(site._id, 'a stopped outage failure was not retried by the 12-hour rule')).retries, 1)
      await passes(3)
      assert.deepEqual(await stateOf(answered._id), ['failed', undefined], 'an outage failure was retried although the store answers it')
      const block = (await detail(east, mine)).website
      assert.deepEqual([block.number, block.pool], [number, 'confirmed'])
    })

    await check(27, async () => {
      const host = 'spent27.example.invalid', kindless = 'kindless27.example.invalid'
      const rec = await create(east, 'https://' + host + '/items/1')
      const site = await website(east, host)
      await unread(site._id)
      // The automatic tries are used up (check 22 counts them). A person's order queues the lookup at once.
      await rows.updateOne({ _id: site._id }, { $set: { retries: 3 } })
      const developer = await person('known-developer-27')
      await col('users').updateOne({ _id: developer._id }, { $set: { twoFactorEnabled: true } })
      await col('platformdevelopers').insertOne({ userId: developer._id, addedAt: new Date() })
      assert.equal((await ok('developer/sites/retry', developer.token, { ownerId: String(east._id), reason: 'page_unreadable' })).queued, 1)
      assert.equal((await row(site._id)).state, 'queued', 'the developer’s retry did not queue a lookup whose tries are used up')
      await unread(site._id)
      const correct = await customerConversation(east, rec, '33827')
      await correct({ change: 'reread' })
      assert.equal((await row(site._id)).state, 'queued', 'the customer’s re-read did not queue a lookup whose tries are used up')
      await unread(site._id)
      assert.equal((await row(site._id)).retries, 3, 'a person’s retry changed the count')

      // A site that finished without saying who sells there is opened once more on the next JST day, outside the count.
      await create(east, 'https://' + kindless + '/items/1')
      await finishSite(east, kindless, { kind: '', invoice: '' })
      const found = await lookup(east, kindless)
      assert.equal(found.state, 'ready')
      await age(found._id)
      const reopened = await until('site without a kind not retried on the next JST day', async () => {
        const r = await row(found._id)
        return r.state === 'queued' && r.siteRetried === true && r
      })
      assert.equal(reopened.retries, undefined, 'the retry of a site without a kind was counted')
      const job = await claimRow(found._id)
      assert.equal((await post(job, answer(job, { kind: '', invoice: '' }))).status, 200)
      await age(found._id)
      await passes(3)
      assert.equal((await row(found._id)).state, 'ready', 'site without a kind retried more than once')
    })

    // Checks 28 to 31: page reads that failed. A waiting room answers with an empty page and the browser then
    // shows its own error page; the worker saves both like any read. They are set aside before the strict check.
    const busyCompany = '架空人気商店株式会社', elsewhere = 'recruit.example.invalid'
    const room = 'https://waitingroom.example.invalid/?c='
    const emptyPage = (url, id) => ({ ...captured(url, '', id), title: 'Invented waiting room' })
    const errorText = 'このサイトにアクセスできません'
    const errorPage = id => ({ ...captured('chrome-error://chromewebdata/', errorText, id), title: 'Invented shop' })
    const delivered = id => [{ route: 'intake/' + id + '/result', failed: false, status: 200 }]
    // The attempt that was dropped: the shop's own pages could not be read, the company stands on another site
    // and the number on the tax office's page. The answer quotes only those two and asks the customer one question.
    const busyQuestion = '領収書の発行者は' + busyCompany + 'でしょうか。'
    function busyShop(job, value) {
      const host = new URL(job.context.merchantUrl).hostname
      const about = captured('https://' + elsewhere + '/company', busyCompany + ' の採用情報です。 直営の店を運営しています。', 's8')
      const sources = [...job.sources, emptyPage(room + '1', 's1'), errorPage('s2'), emptyPage(room + '2', 's3'),
        captured('https://help.' + host + '/', 'ただいまアクセスが集中しています。', 's4'), emptyPage(room + '3', 's5'),
        { ...taxCapture('T1234567800099', '架空別会社株式会社'), id: 's6' }, emptyPage(room + '4', 's7'), about, taxCapture(value, busyCompany)]
      return { sources, report: { summary: secretSummary, question: busyQuestion,
        findings: [{ field: 'companyInfo', basis: 'reasoned', valueJson: JSON.stringify('自社販売'), reason: '掲載されている説明',
          citations: [{ sourceId: about.id, quote: '直営の店を運営しています。' }] }],
        supplier: { shopName: '架空商店', legalName: busyCompany, invoiceNumber: value,
          citations: [{ sourceId: about.id, quote: busyCompany }, { sourceId: 's9', quote: spaced(value) }] } } }
    }
    const setAside = [['s1', 'empty_text'], ['s2', 'not_https'], ['s3', 'empty_text'], ['s5', 'empty_text'], ['s7', 'empty_text']]
    async function dropped(host, value) {
      const rec = await create(east, 'https://' + host + '/items/1')
      const site = await website(east, host)
      const run = await workCycle(job => busyShop(job, value))
      assert.deepEqual(run.results, delivered(site._id), 'the worker dropped its answer over failed page reads')
      return { rec, site, run }
    }

    await check(28, async () => {
      const host = 'busy28.example.invalid', value = 'T1234567800028'
      const { rec, site, run } = await dropped(host, value)
      assert.equal(run.calls, 1, 'the worker spent a correction call on unquoted failed page reads')
      assert.ok(run.files.includes('completed.json') && !run.files.includes('failure.json') && !run.files.includes('repair.json'),
        'worker job files: ' + run.files.join(', '))
      const notes = await run.notes()
      assert.deepEqual(notes?.map(n => [n.id, n.reason]), setAside, 'the failed page reads are noted in the job folder')
      assert.deepEqual([notes[1].url, notes[0].url], ['chrome-error://chromewebdata/', room + '1'])
      const done = await row(site._id)
      assert.deepEqual([done.state, done.failure, done.kind, done.shown.company, done.shown.number], ['ready', '', '', busyCompany, value])
      assert.equal(done.report.question, busyQuestion, 'the worker’s question was not kept with the answer')
      const block = (await detail(east, rec)).website
      assert.deepEqual([block.company, block.number], [busyCompany, value], 'company and number shown on the order')
      assert.ok(block.notes.includes('販売ページとは別のサイト（' + elsewhere + '）の記載です'), 'the line says the company comes from another site')
      const kept = await evidence.findOne({ lookupId: site._id })
      assert.deepEqual(kept.sources.map(s => s.id), ['s0', 's4', 's6', 's8', 's9'], 'the usable pages are kept as evidence, the unquoted ones included')
      const saved = await entry(host)
      assert.deepEqual([saved?.company, saved?.number, saved?.kind || ''], [busyCompany, value, ''], 'confirmed entry written')
    })

    await check(29, async () => {
      const reopen = async site => {
        await age(site._id)
        const r = await until('a site answered from other pages was not reopened on the next JST day', async () => {
          const found = await row(site._id)
          return found.state === 'queued' && found.siteRetried === true && !found.taxJobNumber && found
        })
        assert.equal(r.retries, undefined, 'the reopening was counted as a retry')
      }
      // The shop is open the next day: its own page replaces the first answer and says who sells there.
      const open = 'open29.example.invalid', second = 'T1234567800292', secondCompany = '架空直営株式会社'
      const a = await dropped(open, 'T1234567800291')
      await reopen(a.site)
      const reopened = await workCycle(job => {
        const page = captured(job.context.merchantUrl + 'company', [secondCompany, spaced(second), '直営の店です。'].join(' '), 's1')
        return { sources: [...job.sources, page, taxCapture(second, secondCompany)], report: { summary: secretSummary, question: '',
          findings: [{ field: 'companyInfo', basis: 'reasoned', valueJson: JSON.stringify('自社販売'), reason: '掲載されている説明',
            citations: [{ sourceId: page.id, quote: '直営の店です。' }] }],
          supplier: { shopName: '架空商店', legalName: secondCompany, invoiceNumber: second,
            citations: [{ sourceId: page.id, quote: secondCompany }, { sourceId: page.id, quote: spaced(second) }] } } }
      })
      assert.deepEqual(reopened.results, delivered(a.site._id))
      const replaced = await row(a.site._id)
      assert.deepEqual([replaced.state, replaced.kind, replaced.shown.company, replaced.shown.number], ['ready', '自社販売', secondCompany, second])
      const stored = await entry(open)
      assert.deepEqual([stored.company, stored.number, stored.kind], [secondCompany, second, '自社販売'], 'the shop’s own page did not replace the first answer in the store')

      // The waiting room again and nothing found: the saved answer stays, and the rule does not open the shop again.
      const shut = 'shut29.example.invalid', third = 'T1234567800293'
      const b = await dropped(shut, third)
      await reopen(b.site)
      const nothing = await workCycle(job => ({ sources: [...job.sources, emptyPage(room + '5', 's1'), errorPage('s2'), emptyPage(room + '6', 's3')], report: blank() }))
      assert.deepEqual(nothing.results, delivered(b.site._id), 'a reopening that found nothing during a waiting room was not delivered')
      assert.deepEqual((await stateOf(b.site._id)).concat((await row(b.site._id)).failure), ['failed', undefined, 'page_unreadable'])
      const kept = await entry(shut)
      assert.deepEqual([kept.company, kept.number, !!kept.removed], [busyCompany, third, false], 'a failed reopening removed the saved answer')
      const block = (await detail(east, b.rec)).website
      assert.deepEqual([block.company, block.number, block.pool], [busyCompany, third, 'confirmed'], 'the saved answer left the order')
      await finishedAt(b.site._id, due())
      await passes(3)
      assert.deepEqual(await stateOf(b.site._id), ['failed', undefined], 'a failed reopening was retried although the store holds its answer')

      // A waiting-room answer with a company and no number is an answer: finished, never queued by the rule.
      const { id } = await (await mallSite('mall29.example.invalid'))()
      const partial = await workCycle(job => {
        const about = captured('https://' + elsewhere + '/company', busyCompany + ' の採用情報です。', 's3')
        return { sources: [...job.sources, emptyPage(room + '7', 's1'), errorPage('s2'), about], report: { ...blank(),
          supplier: { shopName: '架空商店', legalName: busyCompany, invoiceNumber: '', citations: [{ sourceId: about.id, quote: busyCompany }] } } }
      })
      assert.deepEqual(partial.results, delivered(id))
      const part = await row(id)
      assert.deepEqual([part.state, part.failure, part.shown.company, part.shown.number], ['ready', '', busyCompany, ''])
      await finishedAt(id, due())
      await passes(3)
      assert.deepEqual(await stateOf(id), ['ready', undefined], 'an answer with a company and no number was retried by the rule')
    })

    await check(30, async () => {
      const next = await mallSite('mall30.example.invalid')
      const kindFrom = (sourceId, quote) => ({ field: 'companyInfo', basis: 'reasoned', valueJson: JSON.stringify('事業者'), reason: '掲載されている説明',
        citations: [{ sourceId, quote }] })
      const files = run => assert.ok(['repair.json', 'skipped-sources.json', 'completed.json'].every(name => run.files.includes(name)) &&
        !run.files.includes('failure.json'), 'worker job files: ' + run.files.join(', '))
      // The answer quotes the browser's error page. The correction is told so and withdraws the finding.
      const { id } = await next()
      const withdrawn = await workCycle(job => ({ sources: [...job.sources, errorPage('s1'), emptyPage(room + '1', 's2')],
        report: { ...blank(), findings: [kindFrom('s1', errorText)] } }),
      payload => ({ summary: payload.report.summary, question: '', findings: [{ field: 'companyInfo', action: 'withdraw', reason: '' }],
        supplierAction: 'keep', repairs: [] }))
      assert.equal(withdrawn.calls, 2, 'a quoted browser error page did not get exactly one correction call')
      assert.deepEqual(withdrawn.corrections[0].evidenceIssues.map(issue => issue.target), ['companyInfo'], 'the correction is told which finding lost its page')
      assert.deepEqual(withdrawn.corrections[0].capturedSources.map(s => s.id), ['s0'], 'a page set aside was offered to the correction')
      assert.deepEqual(withdrawn.results, delivered(id), 'a quoted browser error page failed the job instead of being corrected')
      files(withdrawn)
      assert.deepEqual((await stateOf(id)).concat((await row(id)).failure), ['failed', undefined, 'page_unreadable'])
      await finishedAt(id, due())
      assert.equal((await queued(id, 'a lookup that found nothing during a waiting room was not retried 12 hours later')).retries, 1)

      // The same quote, and the correction quotes a usable page instead: the answer is delivered.
      const other = await next()
      const requoted = await workCycle(job => {
        const page = captured(job.context.merchantUrl, sellerCompany + ' が販売します。 事業者の店です。', 's2')
        return { sources: [...job.sources, errorPage('s1'), page], report: { ...blank(), findings: [kindFrom('s1', errorText)],
          supplier: { shopName: '架空売店', legalName: sellerCompany, invoiceNumber: '', citations: [{ sourceId: page.id, quote: sellerCompany }] } } }
      }, payload => ({ summary: payload.report.summary, question: payload.report.question,
        findings: payload.report.findings.map(f => ({ field: f.field, action: 'keep', reason: f.reason })), supplierAction: 'keep',
        repairs: [{ target: 'companyInfo', citations: [{ sourceId: 's2', quote: '事業者の店です。' }] }] }))
      assert.equal(requoted.calls, 2, 'a quoted browser error page did not get exactly one correction call (re-quoted)')
      assert.deepEqual(requoted.corrections[0].capturedSources.map(s => s.id), ['s0', 's2'])
      assert.deepEqual(requoted.results, delivered(other.id), 'the re-quoted answer was not delivered')
      files(requoted)
      const done = await row(other.id)
      assert.deepEqual([done.state, done.failure, done.kind, done.shown.company], ['ready', '', '事業者', sellerCompany])
    })

    await check(31, async () => {
      const mall = 'mall31.example.invalid', address = 'https://' + mall + '/guide'
      const next = await mallSite(mall)
      const good = job => captured(job.context.merchantUrl, sellerCompany + ' が販売します。 事業者の店です。', 's1')
      const found = page => ({ ...blank(), supplier: { shopName: '架空売店', legalName: sellerCompany, invoiceNumber: '',
        citations: [{ sourceId: page.id, quote: sellerCompany }] } })
      // Only a failed page read after the first source is set aside. Everything else still fails the job at the worker.
      for (const [label, list] of [
        ['an empty first source', job => [{ ...job.sources[0], text: '', hash: hash('') }, good(job)]],
        ['an empty page in the first place', job => [emptyPage(address, 's0'), good(job)]],
        ['a repeated id', job => [...job.sources, good(job), captured(address, 'Invented second page', 's1')]],
        ['an unknown kind', job => [...job.sources, good(job), { ...captured(address, 'Invented page', 's2'), kind: 'page' }]],
        ['a control character', job => [...job.sources, good(job), captured(address, 'Invented' + String.fromCharCode(1) + 'page', 's2')]],
        ['an address with a password', job => [...job.sources, good(job), captured('https://user:invented@' + mall + '/guide', 'Invented page', 's2')]],
        ['a bad digest', job => [...job.sources, good(job), { ...captured(address, 'Invented page', 's2'), hash: 'not-a-digest' }]],
        ['an empty mail source', job => [...job.sources, good(job), { ...captured('', '', 's2'), kind: 'mail', title: 'Invented mail' }]]
      ]) {
        const { id } = await next()
        const run = await workCycle(job => ({ sources: list(job), report: found(good(job)) }))
        assert.ok(run.results.length && run.results.every(p => p.route === 'intake/' + id + '/result' && p.failed), label + ' posted by the worker as a result')
        assert.equal(run.calls, 1, label + ' reached the correction step')
        assert.ok(run.files.includes('failure.json') && !run.files.includes('completed.json'), label + ' worker job files: ' + run.files.join(', '))
        assert.deepEqual((await stateOf(id)).concat((await row(id)).failure), ['failed', undefined, 'evidence_invalid'], label + ' not refused by the worker')
      }
      // The server checks the whole list again: a list that still holds a failed page read is refused there.
      for (const [label, extra] of [['an empty page', emptyPage(address, 's2')], ['a browser error address', errorPage('s2')]]) {
        const { id } = await next()
        const job = await claimRow(id)
        const page = good(job)
        assert.equal((await post(job, { sources: [...job.sources, page, extra], report: found(page) })).status, 400, 'a list holding ' + label + ' accepted by the server')
        assert.deepEqual((await stateOf(id)).concat((await row(id)).failure), ['failed', undefined, 'result_refused'], 'a list holding ' + label + ' accepted by the server')
      }
      assert.equal(await known.countDocuments({ type: 'seller', host: mall }), 0, 'a refused answer was saved')
    })

    // Check 32: a seller found on a mall keeps its line when the site is searched again and that search
    // fails, or finishes without saying who sells there. An item of that site without a seller row waits.
    await check(32, async () => {
      const host = 'mall32.example.invalid', value = 'T1234567800032', registered = '購入日（2024-01-15）に登録あり'
      const next = await mallSite(host)
      const { rec, id } = await next()
      const job = await claimRow(id)
      assert.equal((await post(job, spacedAnswer(job, value))).status, 200)
      await until('tax-office line of the found seller', async () => (await detail(east, rec)).sellers[0].registryLine?.includes(registered))
      const site = await lookup(east, host)
      const correct = await customerConversation(east, rec, '33832')
      let round = 0
      const shown = async (state, waiting) => {
        const view = await detail(east, rec), line = view.sellers[0]
        assert.ok(view.website.text.includes(state), 'the 購入サイト block shows the site’s own state: ' + state)
        assert.deepEqual([line.company, line.number, line.status], [sellerCompany, value, undefined], 'the seller’s own answer left the order: site ' + state)
        assert.ok(line.registryLine?.includes(registered), 'the seller’s registered line left the order: site ' + state)
        const second = await create(east, 'https://' + host + '/shop/waiting-' + (++round), { purchaseDate: '2024-01-15' })
        await passes(3)
        const other = (await detail(east, second)).sellers[0]
        assert.ok(other.text.includes(waiting) && other.company === undefined, 'an item without a seller row does not wait for its site: ' + state)
        assert.equal(await sellers(east, host), 1, 'an item of a site without a kind got a seller search: ' + state)
      }
      await correct({ change: 'reread' })
      const failing = await claimRow(site._id)
      assert.equal((await post(failing, { failed: true, diagnostic: { code: 'output_invalid' } })).status, 200)
      await shown('調査できませんでした（調査結果を検証できませんでした）', '調査できませんでした（調査結果を検証できませんでした）')
      await correct({ change: 'reread' })
      const again = await claimRow(site._id)
      assert.equal((await post(again, answer(again, { kind: '', company: '架空モール株式会社', invoice: '' }))).status, 200)
      await shown('架空モール株式会社', noKind)
    })

    // Check 33: an account whose own seller lookup failed shows the seller another account found, and gets
    // the number row that reads its tax-office page: whether its lookup failed before or after the other's answer.
    await check(33, async () => {
      const mall = 'mall33.example.invalid', items = [1, 2].map(n => 'https://' + mall + '/shop/' + n)
      const values = ['T1234567800331', 'T1234567800332'], registered = '購入日（2024-01-15）に登録あり'
      const mine = [], theirs = []
      for (const item of items) {
        mine.push(await create(east, item, { purchaseDate: '2024-01-15' }))
        theirs.push(await create(west, item, { purchaseDate: '2024-01-15' }))
      }
      // The mall's operator has no number, so nothing is stored for the site and each account searches it.
      const sites = [await website(east, mall), await website(west, mall)]
      for (let i = 0; i < 2; i++) {
        const job = await claim()
        assert.ok(job && sites.some(r => String(r._id) === job.id), 'claim returned another lookup')
        assert.equal((await post(job, answer(job, { kind: '出店者が販売', company: '架空モール株式会社', invoice: '' }))).status, 200)
      }
      const sellerOf = (user, item) => until('pass wrote no seller row for ' + item, () => rows.findOne({ ownerId: user._id, type: 'seller', identity: item }))
      const own = [await sellerOf(east, items[0]), await sellerOf(east, items[1])], failing = [await sellerOf(west, items[0]), await sellerOf(west, items[1])]
      const jobs = new Map()
      for (let i = 0; i < 4; i++) {
        const job = await claim()
        assert.ok(job && !isTaxJob(job), 'four seller lookups wait')
        jobs.set(job.id, job)
      }
      const jobOf = r => jobs.get(String(r._id))
      const fails = r => post(jobOf(r), { failed: true, diagnostic: { code: 'output_invalid' } })
      const finds = (r, value) => post(jobOf(r), spacedAnswer(jobOf(r), value))
      // Page 1: west's lookup fails, then east's finds the seller.
      assert.equal((await fails(failing[0])).status, 200)
      assert.equal((await finds(own[0], values[0])).status, 200)
      // Page 2: east's finds the seller while west's row is claimed, then west's fails.
      assert.equal((await finds(own[1], values[1])).status, 200)
      await passes(3)
      assert.equal((await fails(failing[1])).status, 200)
      const numberRows = await until('an account that shows a stored seller over its own failed lookup got no number row', async () => {
        const found = await rows.find({ ownerId: west._id, type: 'number', 'shown.number': { $in: values } }).toArray()
        return found.length === 2 && found
      })
      assert.deepEqual(numberRows.map(r => r.shown.number).sort(), values)
      assert.deepEqual(await searchJobs(), [], 'a search was queued for a stored seller')
      for (const [i, rec] of theirs.entries()) {
        const line = await until('tax-office line of the stored seller on page ' + (i + 1), async () => {
          const found = (await detail(west, rec)).sellers[0]
          return found.registryLine?.includes(registered) && found
        })
        assert.deepEqual([line.company, line.number, line.pool], [sellerCompany, values[i], 'confirmed'], 'stored seller shown over the failed lookup, page ' + (i + 1))
      }
      for (const [i, rec] of mine.entries()) {
        const line = (await detail(east, rec)).sellers[0]
        assert.deepEqual([line.company, line.number, line.pool], [sellerCompany, values[i], undefined], 'the finder reads its own row')
      }
      assert.equal(await rows.countDocuments({ ownerId: east._id, type: 'number', 'shown.number': { $in: values } }), 0, 'the finder got a number row')
      // The failed lookups are answered by the store: the retry rule leaves them, and the lines stay.
      for (const r of failing) await finishedAt(r._id, due())
      await passes(3)
      for (const r of failing) assert.deepEqual((await stateOf(r._id)).concat((await row(r._id)).failure), ['failed', undefined, 'output_invalid'], 'a failed seller lookup was retried although the store answers it')
      assert.deepEqual(await searchJobs(), [])
      for (const [i, rec] of theirs.entries()) assert.equal((await detail(west, rec)).sellers[0].number, values[i])
    })

    // Check 34: every order is older than the ten-minute overlap, so only the store's change can reach the
    // account that was shown a stored answer. Once that answer is removed it gets its own search.
    await check(34, async () => {
      const host = 'old34.example.invalid'
      const recs = new Map([[east, await create(east, 'https://' + host + '/items/1')], [west, await create(west, 'https://' + host + '/items/2')]])
      const waiting = new Map([[east, await website(east, host)], [west, await website(west, host)]])
      const first = await claim()
      const finder = [east, west].find(user => String(waiting.get(user)._id) === first.id)
      assert.ok(finder, 'claim returned another lookup: ' + first.context.merchantUrl)
      const reader = finder === east ? west : east
      assert.equal((await post(first, answer(first))).status, 200)
      await until('second account’s waiting row left', async () => !await lookup(reader, host))
      await passes(2)
      const old = new Date(Date.now() - 3600000)
      await orders.updateMany({ ownerId: { $in: [east._id, west._id] } }, { $set: { updatedAt: old, createdAt: old } })
      await passes(2)
      assert.equal((await detail(reader, recs.get(reader))).website.pool, 'confirmed')
      const correct = await customerConversation(finder, recs.get(finder), '33834')
      await correct({ change: 'reread' })
      const again = await claimRow(waiting.get(finder)._id)
      assert.equal((await post(again, { sources: answer(again).sources, report: answer(again, { company: '', kind: '' }).report })).status, 200)
      assert.equal((await entry(host)).removed, true, 'entry marked removed')
      const search = await until('the account with old orders got no search after its stored answer was removed', () => lookup(reader, host), 4 * passMs + 1500)
      assert.equal(search.state, 'queued')
    })

    // Check 35: a retry that waits in the queue stays there, still holding the account's own answer, when
    // another account's search stores what it was going to look for.
    await check(35, async () => {
      const host = 'retry35.example.invalid'
      await create(east, 'https://' + host + '/items/1')
      await create(west, 'https://' + host + '/items/2')
      const mine = await website(east, host), theirs = await website(west, host)
      const a = await claim(), b = await claim()
      const eastJob = a.id === String(mine._id) ? a : b, westJob = eastJob === a ? b : a
      assert.deepEqual([eastJob.id, westJob.id], [String(mine._id), String(theirs._id)], 'both accounts wait for the site')
      // East's search finds the company and number, not who sells there. West's stays claimed.
      const kindless = answer(eastJob, { kind: '' })
      kindless.sources.push(taxCapture(number))
      assert.equal((await post(eastJob, kindless)).status, 200)
      await until('site without a kind did not finish', async () => {
        const r = await row(mine._id)
        return r.state === 'ready' && !!r.taxPage
      })
      await age(mine._id)
      const waitingRetry = await until('site without a kind not retried', async () => {
        const r = await row(mine._id)
        return r.state === 'queued' && r.siteRetried === true && !r.taxJobNumber && r
      })
      assert.deepEqual([waitingRetry.repeat, waitingRetry.shown.company], [true, legalName])
      assert.equal((await post(westJob, answer(westJob))).status, 200)
      assert.equal((await entry(host)).kind, '自社販売', 'the store gained the kind')
      await passes(4)
      const after = await row(mine._id)
      assert.deepEqual([after?.state, after?.shown?.company, after?.shown?.number], ['queued', legalName, number],
        'a retry waiting in the queue was withdrawn when another account stored the answer')
    })

    // Check 36: a failed seller lookup the scan queued is not tried again once its site sells its own goods:
    // the order already shows the site's company. A seller the customer asked for and an address with a
    // fixed ruling keep their tries, and a held lookup is due again when its site no longer sells its own goods.
    await check(36, async () => {
      const host = 'mall36.example.invalid', stored = 'stored36.example.invalid'
      const mallCompany = '架空モール株式会社', mallNumber = 'T1234567800361'
      const unreadLine = '調査できませんでした（ページを読めませんでした）'
      const next = await mallSite(host)
      const first = await next()
      await unread(first.id)
      const other = await next()
      await unread(other.id)
      // a: the customer re-reads the site, and it answers that it sells its own goods.
      const site = await lookup(east, host)
      const correct = await customerConversation(east, first.rec, '33836')
      await correct({ change: 'reread' })
      const job = await claimRow(site._id)
      assert.equal((await post(job, answer(job))).status, 200)
      assert.equal((await row(site._id)).kind, '自社販売')
      await until('tax-office page of the re-read site was not read', async () => {
        assert.deepEqual(await searchJobs(), [])
        return (await row(site._id)).taxPage
      })
      for (const { rec } of [first, other]) {
        const line = (await detail(east, rec)).sellers[0]
        assert.deepEqual([line.company, line.number, line.notes.includes(retryNote)], [legalName, number, false],
          'the order does not show the company of a site that sells its own goods')
      }
      for (const { id } of [first, other]) await finishedAt(id, due())
      await passes(3)
      for (const { id } of [first, other]) {
        assert.deepEqual(await stateOf(id), ['failed', undefined], 'a failed seller lookup was retried on a site that sells its own goods')
      }
      assert.deepEqual(await searchJobs(), [], 'a seller page of a site that sells its own goods was offered to the worker')

      // c: a seller the customer asked for keeps its tries. Its line shows the failure and promises the retry.
      await correct({ change: 'business' }, 'seller', other.rec)
      assert.equal((await row(other.id)).state, 'queued', 'the customer’s ruling did not queue the seller')
      await unread(other.id)
      const asked = (await detail(east, other.rec)).sellers[0]
      assert.ok(asked.text.includes(unreadLine) && asked.notes.includes(retryNote), 'the seller the customer asked for does not promise its retry')
      await finishedAt(other.id, due())
      assert.equal((await queued(other.id, 'a seller the customer asked for was not retried')).retries, 1, 'count of the retry the customer’s seller got')
      assert.deepEqual(await stateOf(first.id), ['failed', undefined], 'a failed seller lookup was retried on a site that sells its own goods (second look)')
      await unread(other.id)

      // Due again: the customer corrects the site to a mall, and the held lookup is retried like any other.
      await correct({ change: 'kind', kind: '出店者が販売' })
      assert.equal((await queued(first.id, 'a held seller lookup was not retried once its site no longer sells its own goods')).retries, 1,
        'count of the retry a held seller lookup got')
      await unread(first.id)

      // b: the account has no row for the site. The stored entry stands in, as it does on the order.
      const theirs = await create(west, 'https://' + stored + '/shop/1')
      await finishSite(west, stored, { kind: '出店者が販売', company: mallCompany, invoice: mallNumber })
      const westSeller = await until('pass wrote no seller row for the finding account', () => rows.findOne({ ownerId: west._id, type: 'seller', host: stored }))
      await unread(westSeller._id)
      const item = 'https://' + stored + '/shop/2'
      const mine = await create(east, item)
      const held = await until('pass wrote no seller row for ' + item, () => rows.findOne({ ownerId: east._id, type: 'seller', identity: item }))
      assert.equal(await lookup(east, stored), null, 'the account got a site row of its own')
      await unread(held._id)
      const reread = await customerConversation(west, theirs, '33936')
      await reread({ change: 'reread' })
      const again = await claimRow((await lookup(west, stored))._id)
      assert.equal((await post(again, answer(again, { company: mallCompany, invoice: mallNumber }))).status, 200)
      assert.equal((await entry(stored)).kind, '自社販売', 'the store did not take the site’s new kind')
      const line = (await detail(east, mine)).sellers[0]
      assert.deepEqual([line.company, line.number, line.pool, line.notes.includes(retryNote)], [mallCompany, mallNumber, 'confirmed', false],
        'the stored company is not shown over the failed seller lookup')
      await finishedAt(held._id, due())
      await passes(3)
      assert.deepEqual(await stateOf(held._id), ['failed', undefined], 'a failed seller lookup was retried on a site the store knows to sell its own goods')

      // d: an address with a fixed ruling always gets its own seller lookup, whatever its site row says.
      const ruled = 'https://jp.mercari.com/shops/product/Invented'
      const bought = await create(east, ruled)
      const market = await website(east, new URL(ruled).hostname)
      const fixed = await until('pass wrote no seller row for ' + ruled, () => rows.findOne({ ownerId: east._id, type: 'seller', identity: ruled }))
      await unread(market._id)
      await correct({ change: 'kind', kind: '自社販売' }, 'website', bought)
      await unread(fixed._id)
      await finishedAt(fixed._id, due())
      assert.equal((await queued(fixed._id, 'a seller on an address with a fixed ruling was not retried')).retries, 1,
        'count of the retry a seller on an address with a fixed ruling got')
    })

    // Check 37: a seller lookup that finished with no company found is tried again by itself under the failed
    // lookup's rule: 12 hours later, every 12 hours, three tries in all on the count failures use; never while the
    // store answers the seller or its site sells its own goods, and for one account at a time. A finish that is
    // an answer stays as it is: a seller the lookup could not identify, a private seller, a site without a company.
    const noCompanyLine = '会社情報は見つかりませんでした'
    const mallAnswer = { kind: '出店者が販売', company: '架空モール株式会社', invoice: '' }
    // The worker read the item page and quoted no company from it.
    const noCompanyResult = job => post(job, { sources: [...job.sources, captured(job.context.merchantUrl, 'Invented item page naming no company', 's1')], report: blank() })
    async function noCompany(id) {
      const job = await claimRow(id)
      assert.equal((await noCompanyResult(job)).status, 200)
      const done = await row(id)
      assert.deepEqual([done.state, done.failure, done.shown.state], ['ready', '', 'no-company'])
    }

    await check(37, async () => {
      const host = 'mall37.example.invalid', own = 'own37.example.invalid', plain = 'plain37.example.invalid'
      const next = await mallSite(host)
      const sellerLine = async (user, rec) => (await detail(user, rec)).sellers[0]
      const promised = line => (line.notes || []).includes(retryNote)
      const sellerOf = (user, item) => until('pass wrote no seller row for ' + item, () => rows.findOne({ ownerId: user._id, type: 'seller', identity: item }))

      // a: not within 12 hours, then by itself. The line promised that try from the start.
      const first = await next()
      await noCompany(first.id)
      const shown = await sellerLine(east, first.rec)
      assert.ok(shown.text.includes(noCompanyLine), 'the order does not say that no company was found')
      await finishedAt(first.id, hoursAgo(11))
      await passes(3)
      assert.deepEqual(await stateOf(first.id), ['ready', undefined], 'a seller lookup that found no company was retried after 11 hours')
      await finishedAt(first.id, due())
      const again = await queued(first.id, 'a seller lookup that found no company was not retried after 13 hours')
      assert.deepEqual([again.retries, again.repeat, again.attempts], [1, true, 0], 'the retry of a seller lookup that found no company')
      assert.equal(promised(shown), true, 'no retry promised on a seller line without a company')

      // b: every 12 hours, three tries in all. The promise leaves the line with the last try.
      for (const n of [1, 2, 3]) {
        if (n > 1) {
          await finishedAt(first.id, due())
          assert.equal((await queued(first.id, 'retry ' + n + ' of a seller lookup that found no company was not queued')).retries, n, 'count of retry ' + n)
        }
        await noCompany(first.id)
        const line = await sellerLine(east, first.rec)
        assert.ok(line.text.includes(noCompanyLine), 'the line without a company left the order after retry ' + n)
        assert.equal(promised(line), n < 3, n < 3 ? 'no retry promised after retry ' + n + ' found no company' : 'a retry is still promised after the third retry found no company')
      }
      // However old the finish: the three tries are used up.
      for (const at of [due(), new Date(0)]) {
        await finishedAt(first.id, at)
        await passes(3)
        assert.deepEqual(await stateOf(first.id), ['ready', 3], 'a seller lookup that found no company was retried more than three times')
      }

      // c: a retry that extracts. The answer is stored, and no account opens that store again.
      const second = await next(), value = 'T1234567800372'
      await noCompany(second.id)
      await finishedAt(second.id, due())
      await queued(second.id, 'a second seller lookup that found no company was not retried')
      const job = await claimRow(second.id)
      assert.equal((await post(job, spacedAnswer(job, value))).status, 200)
      const found = await row(second.id)
      assert.deepEqual([found.state, found.failure, found.shown.company, found.shown.number, found.retries], ['ready', '', sellerCompany, value, 1], 'the retried seller answered')
      const saved = await known.findOne({ host, pool: 'confirmed', type: 'seller', identity: second.item })
      assert.deepEqual([saved?.company, saved?.number, !!saved?.removed], [sellerCompany, value, false], 'confirmed entry written by the retry')
      const theirs = await create(west, second.item, { purchaseDate: '2024-01-15' })
      await finishSite(west, host, mallAnswer)
      await passes(3)
      assert.equal(await sellers(west, host), 0, 'second account searched a store a retry had extracted')
      const stored = await sellerLine(west, theirs)
      assert.deepEqual([stored.company, stored.number, stored.pool], [sellerCompany, value, 'confirmed'], 'stored seller shown to the second account')
      assert.deepEqual(await searchJobs(), [])
      await finishedAt(second.id, new Date(0))
      await passes(3)
      assert.deepEqual(await searchJobs(), [], 'a store a retry had extracted was searched again')
      assert.deepEqual(await stateOf(second.id), ['ready', 1])

      // d: a retry that fails. The failed lookup's rule takes it from there, on the same count.
      const third = await next()
      await noCompany(third.id)
      await finishedAt(third.id, due())
      await queued(third.id, 'a third seller lookup that found no company was not retried')
      await unread(third.id)
      assert.deepEqual(await stateOf(third.id), ['failed', 1])
      await finishedAt(third.id, due())
      assert.equal((await queued(third.id, 'a retry that failed was not retried')).retries, 2, 'a failure after a no-company retry did not continue the same count')
      await unread(third.id)

      // e: another account then finds the same store with a number. The store answers: no retry, and the order shows it.
      const fourth = await next(), other = 'T1234567800374'
      await noCompany(fourth.id)
      await create(west, fourth.item, { purchaseDate: '2024-01-15' })
      const finding = await claimRow((await sellerOf(west, fourth.item))._id)
      assert.equal((await post(finding, spacedAnswer(finding, other))).status, 200)
      await finishedAt(fourth.id, due())
      await passes(3)
      assert.deepEqual(await stateOf(fourth.id), ['ready', undefined], 'a seller lookup that found no company was retried although the store answers it')
      const answered = await sellerLine(east, fourth.rec)
      assert.deepEqual([answered.company, answered.number, answered.pool, promised(answered)], [sellerCompany, other, 'confirmed', false],
        'stored seller shown over the line without a company')
      assert.deepEqual(await searchJobs(), [])

      // f: one listed account at a time, also right after the first account's retry found no company again.
      const fifth = await next()
      await create(west, fifth.item, { purchaseDate: '2024-01-15' })
      const both = [fifth.id, (await sellerOf(west, fifth.item))._id]
      for (let i = 0; i < 2; i++) {
        const waiting = await claim()
        assert.ok(waiting && both.some(id => String(id) === waiting.id), 'claim returned another lookup')
        assert.equal((await noCompanyResult(waiting)).status, 200)
      }
      assert.equal(await rows.countDocuments({ _id: { $in: both }, state: 'ready', 'shown.state': 'no-company' }), 2)
      await rows.updateMany({ _id: { $in: both } }, { $set: { finishedAt: due() } })
      const inQueue = () => rows.find({ _id: { $in: both }, state: 'queued' }).toArray()
      const one = (await until('no account retried the store that had no company', async () => {
        const waiting = await inQueue()
        return waiting.length && waiting
      }))[0]
      const held = both.find(id => String(id) !== String(one._id))
      await passes(3)
      assert.equal((await inQueue()).length, 1, 'the other account retried the store while the first retry waited')
      await noCompany(one._id)
      await passes(3)
      assert.deepEqual(await stateOf(held), ['ready', undefined], 'two accounts retried one store together')

      // g: a seller the scan queued, on a site the customer's re-read then answers as selling its own goods.
      // The site's company is the seller: no retry, and no promise of one.
      const kept = await (await mallSite(own))()
      await noCompany(kept.id)
      const site = await lookup(east, own)
      const correct = await customerConversation(east, kept.rec, '33837')
      await correct({ change: 'reread' })
      const reread = await claimRow(site._id)
      assert.equal((await post(reread, answer(reread))).status, 200)
      assert.equal((await row(site._id)).kind, '自社販売')
      await until('tax-office page of the re-read site was not read', async () => {
        assert.deepEqual(await searchJobs(), [])
        return (await row(site._id)).taxPage
      })
      await finishedAt(kept.id, due())
      await passes(3)
      assert.deepEqual(await stateOf(kept.id), ['ready', undefined], 'a seller lookup that found no company was retried on a site that sells its own goods')
      const siteLine = await sellerLine(east, kept.rec)
      assert.deepEqual([siteLine.company, siteLine.number, promised(siteLine)], [legalName, number, false],
        'the order does not show the company of a site that sells its own goods')

      // h: not this rule. A seller the lookup could not identify, a private seller, and a site without a company stay.
      const ruled = async (kind, state) => {
        const { id } = await next()
        const ruling = await claimRow(id)
        assert.equal((await post(ruling, answer(ruling, { kind, company: '', invoice: '' }))).status, 200)
        const done = await row(id)
        assert.deepEqual([done.state, done.failure, done.shown.state], ['ready', '', state])
        return id
      }
      const unidentified = await ruled('特定できない', 'unidentified'), individual = await ruled('個人', 'private')
      const bought = await create(east, 'https://' + plain + '/items/1')
      await finishSite(east, plain, { kind: '自社販売', company: '', invoice: '' })
      const bare = await lookup(east, plain)
      assert.deepEqual([bare.state, bare.kind, bare.shown.state], ['ready', '自社販売', 'no-company'])
      for (const id of [unidentified, individual, bare._id]) await finishedAt(id, due())
      await passes(3)
      assert.deepEqual(await stateOf(unidentified), ['ready', undefined], 'a seller the lookup could not identify was retried')
      assert.deepEqual(await stateOf(individual), ['ready', undefined], 'a private seller was retried')
      assert.deepEqual(await stateOf(bare._id), ['ready', undefined], 'a site that finished without a company was retried')
      const bareSite = (await detail(east, bought)).website
      assert.ok(bareSite.text.includes('運営会社は見つかりませんでした') && !bareSite.text.includes(retryNote), 'the site line without a company promises a retry')
      assert.deepEqual(await searchJobs(), [], 'a lookup that is not this rule’s was offered to the worker')
    })

    if (failed.length) process.exitCode = 1
  } finally {
    if (server && server.exitCode === null) { server.kill(); await closed }
    await mongoose.disconnect()
    if (mongo) await mongo.stop()
    await fsp.rm(directory, { recursive: true, force: true, maxRetries: 5 })
  }
}
main().catch(error => { console.error('SETUP/teardown:', error.message); process.exitCode = 1 })

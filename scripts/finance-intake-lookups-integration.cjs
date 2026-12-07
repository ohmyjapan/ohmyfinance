'use strict'
// Run with node against the built app. Each run creates its own loopback server and MongoDB.
// OMF_LOOKUPS_APP_ROOT selects a compiled fixture copy. Only the final, separately labelled
// real-worker leg needs a CLI login. The other workers post invented evidence over HTTP.
const assert = require('node:assert/strict')
const { spawn, execFile } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const net = require('node:net')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { once } = require('node:events')
const { setTimeout: pause } = require('node:timers/promises')
const { promisify } = require('node:util')
const { MongoMemoryServer } = require('mongodb-memory-server')
const mongoose = require('mongoose')
const jwt = require('jsonwebtoken')
const root = path.resolve(__dirname, '..')
const appRoot = path.resolve(process.env.OMF_LOOKUPS_APP_ROOT || root)
const dbName = 'intake_lookup_regression'
const hash = text => crypto.createHash('sha256').update(text).digest('hex')
const freshId = () => new mongoose.Types.ObjectId()
const blankReport = () => ({ summary: '調査終了', question: '', findings: [], supplier: null })
const legalName = '株式会社テスト青葉'
const sourceFor = (job, kind = 'web', id = 's1') => {
  const text = kind === 'web' ? legalName + ' が直営で販売します。' : 'Synthetic private note for ' + legalName
  return { id, kind, title: 'Synthetic evidence', url: kind === 'web' ? job.context.merchantUrl : '',
    text, hash: hash(text), capturedAt: new Date().toISOString() }
}
function companyReport(source) {
  return { ...blankReport(), supplier: { shopName: '青葉', legalName, invoiceNumber: '',
    citations: [{ sourceId: source.id, quote: legalName }] } }
}

const passMs = 1000
const number = 'T1234567800001'
const secretSummary = 'Developer-only invented observation'
const shopHeaders = ['번호(NO)', '현재상태(現在ステタス)', '사이트(サイト)', '물품정보(商品情報)', '스토어(ストア)', '주문번호(注文番号)',
  '결제일(決済日)', '상품가(商品価)', '수량(数量)', '국내송료(国内送料)', '국내송금료(国内送金料)', '소비세(消費税)', '추가금(追加金)',
  '차감금(差し引き金)', '포인트(point)', '지불액(支払金)', '현지주문총액', '주문일(注文日)', '주문자(注文者)', '결제방식(決済方法)', '송료지불(送料支払)']
function shopFile(hosts) {
  const tr = cells => '<tr>' + cells.map(v => '<td>' + v + '</td>').join('') + '</tr>'
  return Buffer.from('\ufeff<table>' + tr(['구매 주문 리스트']) + '</table><table>' + tr(shopHeaders) +
    hosts.map((host, i) => tr([i + 1, '주문완료', 'https://' + host + '/items/' + i, 'Invented item ' + i, 'Invented shop',
      'Synthetic-' + i, '2020-01-02', 1, 1, 0, 0, 0, 0, 0, 0, 1, 1, '2020-01-03', 'test', '', ''])).join('') + '</table>')
}
const auctionUrl = id => 'https://auctions.yahoo.co.jp/jp/auction/' + id
const auctionExtra = mark => ({ 'ファイルの種類': 'オークション送金リスト', '出品者区分': mark })
function orderSheet(links) {
  const xlsx = require('xlsx')
  const book = xlsx.utils.book_new()
  const sheet = xlsx.utils.aoa_to_sheet([['伝票番号', '一次決済日', '送金日', '商品金額', '商品url', '国内送料', '処理担当者'],
    ['InventedSheet1', '2020-01-01', '2020-01-02', 1, links.join('\n'), 0, '']])
  xlsx.utils.book_append_sheet(book, sheet, 'Orders')
  return xlsx.write(book, { type: 'buffer', bookType: 'xlsx' })
}
function auctionHtml(auctionId, isStore) {
  return '<script id="__NEXT_DATA__" type="application/json">' + JSON.stringify({ props: { pageProps: {
    initialState: { item: { detail: { item: { auctionId, seller: { isStore, aucUserId: 'DemoStore' } } } } }
  } } }) + '</script>'
}
async function until(message, read, timeout = 12000) {
  const end = Date.now() + timeout
  do {
    const result = await read()
    if (result) return result
    await pause(75)
  } while (Date.now() < end)
  assert.fail(message)
}
function captured(url, text, id = 's1') {
  return { id, kind: 'web', title: 'Invented page', url, text, hash: hash(text), capturedAt: new Date().toISOString() }
}
const taxUrl = value => 'https://www.invoice-kohyo.nta.go.jp/regno-search/detail?selRegNo=' + value.slice(1)
const taxSource = '出典：国税庁適格請求書発行事業者公表サイト（国税庁）'
const taxText = ({ name = legalName, invoice = number, end = [], person = false } = {}) => [
  '登録番号で検索', name + 'の情報', '最新情報', '登録番号', [...invoice].join(' '),
  '氏名又は名称', name, '登録年月日', '令和5年10月1日', ...end,
  ...(person ? [] : ['本店又は主たる事務所の所在地', '架空市']),
  '最終更新年月日', '令和6年1月1日', '履歴情報'
].join('\n')
function taxCapture(text = taxText(), url = taxUrl(number)) {
  return { ...captured(url, text, 's2'), capturedAt: '2024-01-30T16:00:00Z' }
}
function siteAnswer(job, { kind = '自社販売', basisPage = 'own', shopName = '架空商店', pageName = '架空商店',
  company = legalName, invoice = number } = {}) {
  const page = captured(job.context.merchantUrl + 'company', [pageName, company, invoice, '直営の店です。'].join(' '))
  const pages = [...job.sources, page]
  const report = { ...blankReport(), summary: secretSummary, supplier: { shopName, legalName: company, invoiceNumber: invoice,
    citations: [{ sourceId: page.id, quote: page.text }] } }
  if (kind) {
    let source = page, quote = '直営の店です。'
    if (basisPage === 'context') { source = job.sources[0]; quote = '特定商取引法' }
    if (basisPage === 'elsewhere') {
      source = captured('https://elsewhere.example.invalid/', quote, 's2')
      pages.push(source)
    }
    report.findings.push({ field: 'companyInfo', basis: 'reasoned', valueJson: JSON.stringify(kind),
      reason: '掲載されている説明', citations: [{ sourceId: source.id, quote }] })
  }
  return { sources: pages, report }
}

async function main() {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'omf-lookup-'))
  let mongo, server, closed, auctionServer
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
    const requests = [], responses = new Map()
    const auctionPause = 140
    auctionServer = http.createServer((req, res) => {
      const id = req.url.split('/').at(-1)
      requests.push({ url: req.url, method: req.method, cookie: req.headers.cookie, agent: req.headers['user-agent'], at: Date.now() })
      const reply = responses.get(id)
      if (reply) reply(res, id)
      else res.writeHead(404).end()
    })
    auctionServer.listen(0, '127.0.0.1')
    await once(auctionServer, 'listening')
    const env = { ...process.env, MONGO_URI: uri, NUXT_MONGO_URI: uri, MONGODB_URI: uri,
      OMF_INTAKE_SELLER_PASS_MS: String(passMs), OMF_INTAKE_AUCTION_ORIGIN: 'http://127.0.0.1:' + auctionServer.address().port,
      OMF_INTAKE_AUCTION_PAUSE_MS: String(auctionPause),
      JWT_SECRET: secret, NODE_ENV: 'production', OMF_DATA_DIR: directory, OMF_SYNC_SCHEDULE_MS: '0',
      HOST: '127.0.0.1', NITRO_HOST: '127.0.0.1', PORT: String(port), NITRO_PORT: String(port), BASE_URL: origin }
    for (const key of ['SLACK_BOT_TOKEN', 'SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'OMF_GMAIL_CLIENT_ID', 'OMF_GMAIL_CLIENT_SECRET']) env[key] = ''
    server = spawn(process.execPath, ['.output/server/index.mjs'], { cwd: appRoot, env, windowsHide: true, stdio: 'ignore' })
    closed = once(server, 'exit')
    let healthy = false
    for (let i = 0; i < 300 && !healthy; i++) {
      if (server.exitCode !== null) throw Error('Built server exited at startup')
      const health = await fetch(origin + '/api/health', { signal: AbortSignal.timeout(1000) })
        .then(r => r.json()).catch(() => null)
      if (health?.database?.connected) { assert.equal(health.database.name, dbName); healthy = true }
      else await pause(200)
    }
    assert.ok(healthy, 'owned built app connected to throwaway database')
    await mongoose.connect(uri)
    const col = name => mongoose.connection.db.collection(name)
    const rows = col('financeintakelookups'), accounts = col('financeintakelookupaccounts')
    const evidence = col('financeintakelookupevidence')
    // One store of known numbers serves every account. Each check starts with it empty.
    const known = col('financeknownnumbers')
    await pause(2 * passMs)
    const initialCollections = await mongoose.connection.db.listCollections({ name: /^financeintake(lookup|auction)/ }).toArray()
    const initialCounts = {}
    for (const { name } of initialCollections) initialCounts[name] = await col(name).countDocuments()
    const cli = path.join(__dirname, 'manage-lookups.ts')
    const manage = (...args) => promisify(execFile)(process.execPath, ['--import', 'tsx', cli, ...args],
      { cwd: root, env, windowsHide: true, timeout: 120000 })
    const person = async (name, twoFactorEnabled = false) => {
      const _id = freshId(), email = name + '@example.invalid'
      await col('users').insertOne({ _id, name, email, isActive: true, isEmailVerified: true, sessionVersion: 0, twoFactorEnabled })
      return { _id, email, token: jwt.sign({ userId: String(_id), email, sv: 0 }, secret, { expiresIn: '3h' }) }
    }
    const developer = await person('lookup-developer', true)
    await col('platformdevelopers').insertOne({ userId: developer._id, addedAt: new Date() })
    const owner = await person('lookup-worker'), listed = await person('listed-east')
    const second = await person('listed-west'), unlisted = await person('ordinary')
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
    const worker = await pair(owner, '11111'), other = await pair(listed, '22222')
    const sameOwner = await ok('finance-chat/agents', owner.token, { accountIds: (await col('financechatagents')
      .findOne({ _id: new mongoose.Types.ObjectId(worker.id) })).accountIds, researchEnabled: true })
    const intake = 'finance-research/worker/intake/'
    const claim = async (agent = worker) => (await ok(intake + 'claim', agent.token, {})).job
    const post = (job, body, agent = worker, action = 'result') =>
      call(intake + job.id + '/' + action, agent.token, { lease: job.lease, ...body })
    const row = key => rows.findOne({ _id: new mongoose.Types.ObjectId(key) })
    const operator = { key: 'worker', ownerId: owner._id }
    const memberships = [listed, second].map(p => ({ key: 'account:' + p._id, ownerId: p._id }))
    const serviceFile = path.join(root, 'server/services/financeIntakeLookupService.ts')
    let service
    if (fs.existsSync(serviceFile)) {
      require('tsx/cjs')
      service = require(serviceFile)
    }
    async function queue(label, type = 'website', newestOrderAt = new Date(), person = listed) {
      const host = label + '.example.invalid'
      const input = { ownerId: String(person._id), type, host, identity: type === 'website' ? '' : 'seller-id:' + label,
        merchantUrl: 'https://' + host + (type === 'website' ? '/' : '/items/one'),
        merchant: type === 'website' ? '' : '青葉販売部', newestOrderAt }
      // Baseline only: there is no service yet. Give the old HTTP route a waiting row to find.
      if (!service) return String((await rows.insertOne({ ...input, state: 'queued' })).insertedId)
      return String(await service.queueIntakeLookup(input))
    }
    async function mustClaim(id) {
      const job = await claim()
      assert.ok(job, 'worker intake/claim returned { job: null } for a waiting lookup')
      assert.equal(job.id, id, 'claim selected the expected lookup')
      return job
    }
    async function perOrder() {
      const record = await ok('finance-intake/records', owner.token, { values: { description: 'Invented receipt',
        merchantUrl: 'https://receipt.example.invalid/one' } })
      await ok('finance-intake/records/' + record.id + '/research', owner.token, { revision: record.revision,
        researchRevision: 0, requestId: crypto.randomUUID() })
      return record
    }
    async function check(number, fn) {
      if (process.env.OMF_LOOKUPS_CHECK && !process.env.OMF_LOOKUPS_CHECK.split(',').includes(String(number))) return
      try {
        await rows.deleteMany({})
        await evidence.deleteMany({})
        await known.deleteMany({})
        await accounts.deleteMany({})
        // Later groups get fresh accounts. Their timer can keep running across groups
        // without an earlier group's orders becoming eligible again.
        if ((typeof number === 'number' && number >= 8 && number !== 17) || number === 'real-worker') {
          east = await person('east-' + number)
          west = await person('west-' + number)
        } else { east = listed; west = second }
        if (number !== 9) await accounts.insertMany([operator, membership(east), membership(west)].map(doc => ({ ...doc })))
        await fn()
        console.log('PASS lookups:' + number)
      } catch (error) {
        failed.push(number)
        console.log('FAIL lookups:' + number + ' ' + error.message.split('\n')[0])
      }
    }

    let east, west
    const membership = user => ({ key: 'account:' + user._id, ownerId: user._id })
    const orders = col('financeintakerecords')
    const pages = col('financeintakeauctionpages')
    const urlOf = label => 'https://' + label + '.example.invalid/one'
    const recordPath = id => 'finance-intake/records/' + id
    const create = (user, address, values = {}, extra = {}) => ok('finance-intake/records', user.token,
      { values: { description: 'Invented order', merchantUrl: address, ...values }, extra })
    const detail = (user, record) => ok(recordPath(record.id) + '/seller', user.token)
    const list = user => ok('finance-intake/records', user.token)
    const lookup = (user, host) => rows.findOne({ ownerId: user._id, type: 'website', host })
    const website = (user, host) => until('pass wrote no website row for ' + host, () => lookup(user, host))
    async function importFile(user, name, bytes, kind) {
      const file = await fetch(origin + '/api/finance-intake/files?name=' + name, { method: 'POST',
        headers: { authorization: 'Bearer ' + user.token, 'content-type': name.endsWith('.xlsx') ?
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'application/vnd.ms-excel' }, body: bytes })
      assert.equal(file.status, 200, 'upload ' + kind)
      const upload = await file.json()
      assert.equal(upload.fileType?.kind, kind)
      const fileRoute = 'finance-intake/files/' + upload.document.id
      const sheet = await ok(fileRoute + '/sheet', user.token)
      return ok(fileRoute + '/import', user.token, { sheet: sheet.sheet, headerRow: 1, mapping: sheet.mapping,
        extras: sheet.extras, defaults: { service: 'Invented service', account: '', currency: 'JPY' } })
    }
    const importShop = (user, hosts) => importFile(user, 'invented-shop.xls', shopFile(hosts), 'proxy-shop-order-list')
    const importSheet = (user, links) => importFile(user, 'invented-sheet.xlsx', orderSheet(links), 'proxy-order-sheet')
    const sellerRow = (user, identity) => rows.findOne({ ownerId: user._id, type: 'seller', identity })
    const awaitSeller = (user, identity) => until('pass wrote no seller row for ' + identity, () => sellerRow(user, identity))
    async function finishWebsite(user, host, options) {
      const r = await website(user, host)
      const job = await mustClaim(String(r._id))
      const answer = siteAnswer(job, options)
      if (options?.taxPage) answer.sources.push(options.taxPage)
      assert.equal((await post(job, answer)).status, 200, 'deliver website result')
    }
    const rawOrder = (user, key, host, stamp) => ({ _id: freshId(), ownerId: user._id, key,
      values: { merchantUrl: 'https://' + host + '/' + key }, history: [], extra: {}, archived: false,
      revision: 1, createdAt: stamp, updatedAt: stamp })

    await check(1, async () => {
      const newest = await queue('recent', 'website', new Date(2000))
      const older = await queue('older', 'website', new Date(1000))
      const seller = await queue('newest-seller', 'seller', new Date(4000))
      const retry = await queue('repeat', 'website', new Date(5000))
      // Represent a completed first attempt followed by an explicit re-queue.
      await rows.updateOne({ _id: new mongoose.Types.ObjectId(retry) }, { $set: { repeat: true } })
      await queue('ordinary', 'website', new Date(6000), unlisted)
      await accounts.deleteOne({ key: 'worker' })
      assert.equal(await claim(), null)
      assert.equal(await claim(other), null)
      await accounts.insertOne(operator)
      assert.equal(await claim(other), null, 'another account cannot take a listed lookup')
      const record = await perOrder()
      assert.equal((await claim()).context.recordId, record.id, 'own per-order lookup goes first')
      for (const id of [newest, older, seller, retry]) {
        const job = await mustClaim(id)
        assert.equal((await post(job, { stage: 'web' }, sameOwner, 'progress')).status, 409)
        assert.equal((await post(job, { failed: true }, other)).status, 409)
        assert.equal((await post(job, { stage: 'web' }, worker, 'progress')).status, 200)
        assert.equal((await post(job, { failed: true, diagnostic: { code: 'timed_out' },
          sources: [...job.sources, sourceFor(job, 'mail')] })).status, 200)
        const r = await row(id)
        assert.equal(r.state, 'failed')
        assert.equal(r.failure, 'timed_out')
        assert.doesNotMatch(JSON.stringify(r), /Synthetic private/)
        assert.equal(await evidence.countDocuments(), 0)
      }
      assert.equal(await claim(), null, 'unlisted account is never offered')
    })

    await check(2, async () => {
      const { emptyValues } = await import('../shared/finance-draft.mjs')
      for (const type of ['website', 'seller']) {
        const job = await mustClaim(await queue(type, type))
        assert.deepEqual(Object.keys(job).sort(), ['context', 'id', 'instruction', 'lease', 'mode', 'sources'])
        assert.equal(job.mode, 'intake')
        const ctx = job.context, day = ctx.source.purchaseDate
        assert.match(day, /^\d{4}-\d\d-\d\d$/)
        const merchant = type === 'seller' ? '青葉販売部' : ''
        const merchantUrl = 'https://' + type + '.example.invalid/' + (type === 'seller' ? 'items/one' : '')
        const source = { kind: 'intake', purchaseDate: day, merchant, merchantUrl, description: '',
          orderId: '', externalOrderId: '', amount: '', currency: '', service: '', account: '' }
        assert.deepEqual(ctx, { kind: 'intake', merchantUrl, merchant, source, values: emptyValues({ purchaseDate: day, description: '' }),
          references: {}, documents: [], lessons: [] })
        assert.equal(job.sources.length, 1)
        assert.deepEqual(JSON.parse(job.sources[0].text), { source, values: ctx.values, instruction: job.instruction })
        assert.equal(job.sources[0].hash, hash(job.sources[0].text))
        for (const word of ['特定商取引法', '検索', 'invoice-kohyo.nta.go.jp/regno-search/detail?selRegNo=', 'companyInfo', 'reasoned',
          ...(type === 'website' ? ['自社販売', '出店者が販売', '個人が出品', '出店者と個人'] : ['事業者', '個人', '特定できない'])]) {
          assert.ok(job.instruction.includes(word), 'instruction includes ' + word)
        }
      }
    })

    async function simulate(makeAnswer) {
      const { ResearchWorker } = await import('../research-worker/worker.mjs')
      const posts = []
      class ObservedWorker extends ResearchWorker {
        async api(route, body) {
          try { const result = await super.api(route, body); posts.push([route, 200]); return result }
          catch (error) { posts.push([route, Number(error.message.split(' ').at(-1))]); throw error }
        }
      }
      const simulated = new ObservedWorker({ baseUrl: origin, token: worker.token, inferenceDirectory: directory }, directory, {
        log() {}, async invokeInterpreter(cli, args, options) {
          const file = options.env.OMF_RESEARCH_JOB_FILE
          const job = JSON.parse(await fsp.readFile(file, 'utf8'))
          const { sources, report } = makeAnswer(job)
          await fsp.writeFile(path.join(path.dirname(file), 'evidence.json'), JSON.stringify({ sources }))
          return JSON.stringify({ structured_output: report })
        } })
      assert.equal(await simulated.cycle(), true, 'worker claimed a lookup')
      return posts
    }
    await check(3, async () => {
      for (const [type, kind, invalid] of [['website', '自社販売', false], ['seller', '事業者', false], ['website', '自社販売', true]]) {
        const id = await queue('cycle-' + (invalid ? 'invalid' : type), type)
        await simulate(job => {
          const web = sourceFor(job)
          return { sources: [...job.sources, web], report: { ...companyReport(web), findings: [{ field: 'companyInfo',
            valueJson: JSON.stringify(kind), basis: 'reasoned', reason: 'ページに記載', citations: [{ sourceId: web.id, quote: invalid ? 'absent quote' : web.text }] }] } }
        })
        const r = await row(id)
        assert.equal(r.state, invalid ? 'failed' : 'ready')
        if (invalid) assert.equal(r.failure, 'output_invalid')
        else assert.equal(r.report.findings[0].value, kind)
      }
    })
    await check(4, async () => {
      for (const kind of ['mail', 'document']) {
        const id = await queue('cited-' + kind)
        const posts = await simulate(job => {
          const privateSource = sourceFor(job, kind)
          return { sources: [...job.sources, privateSource], report: companyReport(privateSource) }
        })
        assert.deepEqual(posts.filter(([route]) => route.endsWith('/result')).map(([, status]) => status), [400, 409, 409])
        const r = await row(id)
        assert.equal(r.state, 'failed')
        assert.equal(r.failure, 'non_public_source')
        assert.doesNotMatch(JSON.stringify(r), /Synthetic private/)
        assert.equal(await evidence.countDocuments(), 0)
      }
      const job = await mustClaim(await queue('public'))
      const web = sourceFor(job), mail = sourceFor(job, 'mail', 's2')
      assert.equal((await post(job, { sources: [...job.sources, web, mail], report: companyReport(web) })).status, 200)
      const kept = JSON.stringify(await evidence.find({}).toArray())
      assert.ok(kept.includes(web.text))
      assert.doesNotMatch(kept + JSON.stringify(await row(job.id)), /Synthetic private|"kind":"mail"/)
      for (const which of ['none', 'elsewhere', 'own']) {
        const j = await mustClaim(await queue('empty-' + which)), page = sourceFor(j)
        if (which === 'elsewhere') page.url = 'https://another.example.invalid/'
        const sources = which === 'none' ? j.sources : [...j.sources, page]
        assert.equal((await post(j, { sources, report: blankReport() })).status, 200)
        const r = await row(j.id)
        assert.equal(r.state, which === 'own' ? 'ready' : 'failed')
        assert.equal(r.failure, which === 'own' ? '' : 'page_unreadable')
        assert.equal(r.report?.supplier ?? null, null)
      }
    })
    await check(5, async () => {
      const id = await queue('lost'), filter = { _id: new mongoose.Types.ObjectId(id) }
      const past = new Date(Date.now() - 30 * 60000)
      await rows.updateOne(filter, { $set: { createdAt: past, updatedAt: past, 'events.0.at': past } })
      await col('financechatagents').updateMany({}, { $set: { lastSeenAt: past } })
      assert.equal((await row(id)).state, 'queued')
      const first = await mustClaim(id)
      await rows.updateOne(filter, { $set: { leaseUntil: past } })
      const secondJob = await mustClaim(id)
      assert.notEqual(first.lease, secondJob.lease)
      assert.equal((await post(first, { failed: true })).status, 409)
      await rows.updateOne(filter, { $set: { leaseUntil: past } })
      assert.equal(await claim(), null)
      assert.equal((await row(id)).failure, 'worker_lost')
    })
    await check(6, async () => {
      const record = await perOrder()
      const j = await claim(), web = sourceFor(j)
      assert.equal(j.context.recordId, record.id)
      assert.equal((await post(j, { sources: [...j.sources, web], report: companyReport(web) })).status, 200)
      const route = 'finance-intake/records/' + record.id + '/research'
      const result = await ok(route, owner.token)
      const confirmed = await ok(route + '/confirm', owner.token, { confirm: true, revision: record.revision,
        researchRevision: result.research.revision })
      assert.equal(confirmed.record.values.supplierName, legalName)
      assert.equal(confirmed.research.state, 'confirmed')
    })
    await check(7, async () => {
      assert.ok(fs.existsSync(cli), 'scripts/manage-lookups.ts does not exist')
      await accounts.deleteMany({})
      for (const [args, key, p] of [[['worker', 'set'], 'worker', owner], [['accounts', 'add'], memberships[0].key, listed]]) {
        assert.match((await manage(...args, p.email)).stdout, /DRY RUN/i)
        assert.equal(await accounts.countDocuments({ key }), 0)
        await manage(...args, p.email, '--apply')
        assert.equal(String((await accounts.findOne({ key })).ownerId), String(p._id))
      }
      assert.match((await manage('worker', 'show')).stdout, new RegExp(owner._id))
      assert.match((await manage('accounts', 'show')).stdout, new RegExp(listed._id))
      assert.match((await manage('accounts', 'remove', String(listed._id))).stdout, /DRY RUN/i)
      assert.ok(await accounts.findOne({ key: memberships[0].key }))
      await manage('accounts', 'remove', String(listed._id), '--apply')
      assert.equal(await accounts.findOne({ key: memberships[0].key }), null)
      await assert.rejects(manage('accounts', 'add', 'missing@example.invalid', '--apply'), /No user/i)
      assert.equal(await accounts.countDocuments(), 1)
    })
    await check(8, async () => {
      const hosts = ['alpha.example.invalid', 'alpha.example.invalid', 'beta.example.invalid']
      assert.equal((await importShop(east, hosts)).batch.counts.new, hosts.length)
      assert.equal((await importShop(east, hosts)).batch.counts.unchanged, hosts.length)
      await importShop(unlisted, hosts)
      const a = await website(east, hosts[0])
      await website(east, hosts[2])
      assert.equal(await rows.countDocuments({ ownerId: east._id, type: 'website' }), 2)
      // Resolve the first account completely before listing the same host in the second.
      for (let i = 0; i < 2; i++) {
        const job = await claim()
        assert.ok(job)
        const answer = siteAnswer(job)
        answer.sources.push(taxCapture())
        assert.equal((await post(job, answer)).status, 200)
      }
      // A third site fails in the first account, so the store of known numbers holds nothing for it.
      const failing = 'gamma.example.invalid'
      await create(east, 'https://' + failing + '/items/1')
      const failedJob = await mustClaim(String((await website(east, failing))._id))
      assert.equal((await post(failedJob, { failed: true, diagnostic: { code: 'output_invalid' } })).status, 200)
      await importShop(west, hosts)
      const waiting = await create(west, 'https://' + failing + '/items/2')
      const b = await website(west, failing)
      assert.notEqual(String(a._id), String(b._id))
      assert.equal(b.state, 'queued')
      const own = await detail(west, waiting)
      assert.match(JSON.stringify(own), /運営会社を調査中/, 'second account reads its own waiting website')
      assert.doesNotMatch(JSON.stringify(own), /調査できませんでした/, 'second account reads its own waiting website')
      // The two found sites are answered from the one store: the second account searches neither.
      await pause(2 * passMs)
      assert.equal(await rows.countDocuments({ ownerId: west._id, type: 'website', host: { $in: hosts } }), 0,
        'second account searched a site the store already knows')
      const record = (await list(west)).records.find(r => r.values.merchantUrl.includes(hosts[0]))
      const blocks = await detail(west, record)
      assert.deepEqual([blocks.website.company, blocks.website.number, blocks.website.pool], [legalName, number, 'confirmed'])
      assert.doesNotMatch(JSON.stringify([blocks, record, own, await list(west)]), new RegExp(secretSummary))
      const ownRecord = (await list(east)).records.find(r => r.values.merchantUrl.includes(hosts[0]))
      assert.match(JSON.stringify(await detail(east, ownRecord)), new RegExp(legalName))
      assert.equal(await rows.countDocuments({ ownerId: unlisted._id }), 0, 'unlisted account acquired a lookup')
      const ordinary = (await list(unlisted)).records[0]
      assert.equal(ordinary.website, undefined)
      assert.equal(ordinary.sellers, undefined)
      assert.equal((await detail(unlisted, ordinary)).website ?? null, null)
      await accounts.deleteOne({ key: membership(west).key })
      assert.equal((await list(west)).records[0].website, undefined)
      assert.equal(await claim(), null)
    })

    await check(9, async () => {
      assert.ok(Object.values(initialCounts).every(n => n === 0), 'before the first account was listed, a pass stored a document')
      await pause(2 * passMs)
      for (const c of [rows, accounts, evidence]) assert.equal(await c.countDocuments(), 0, 'no listed account: ' + c.collectionName)
      const db = mongoose.connection.db
      // Keep the first two scans until the 1,200 upserts finish. The default capped
      // profile can already have rolled over by the time the last batch is visible.
      if (!await db.listCollections({ name: 'system.profile' }).hasNext()) {
        await db.createCollection('system.profile', { capped: true, size: 64 * 1024 * 1024 })
      }
      await db.command({ profile: 1, filter: { $or: [{ 'command.find': orders.collectionName }, { 'command.collection': orders.collectionName }] } })
      try {
        const stamp = new Date(Date.now() - 3600000)
        const backlog = Array.from({ length: 1200 }, (_, i) => rawOrder(east, 'backlog-' + i, 'batch-' + i + '.example.invalid',
          new Date(+stamp + (i < 600 ? 0 : i))))
        await orders.insertMany(backlog)
        await accounts.insertMany([operator, membership(east)])
        await website(east, 'batch-0.example.invalid')
        await until('all 1200 orders, including the 600 with one stamp', async () =>
          await rows.countDocuments({ ownerId: east._id }) === 1200, 90000)
        const profile = col('system.profile')
        const scanned = await profile.find({ 'command.find': orders.collectionName, 'command.filter.ownerId': east._id,
          'command.sort.updatedAt': 1 }).sort({ ts: 1 }).toArray()
        const cumulative = []
        for (const q of scanned) {
          const count = (q.nreturned || 0) + (q.cursorid ? (await profile.find({ 'command.getMore': q.cursorid }).toArray())
            .reduce((n, more) => n + more.nreturned, 0) : 0)
          if (count) cumulative.push(count)
          assert.match(q.planSummary, /IXSCAN.*ownerId: 1, updatedAt: 1/, 'actual pass uses account and stamp index')
          assert.equal(q.command.projection?.history, undefined)
          assert.ok(Object.keys(q.command.projection || {}).some(k => k.includes('merchantUrl')), 'narrow order projection')
        }
        assert.deepEqual(cumulative.slice(0, 3), [500, 500, 200], 'backfill advances in three passes; profiler returned ' + JSON.stringify(cumulative))
        const rec = await create(east, urlOf('typed'))
        const typed = await website(east, 'typed.example.invalid')
        await ok(recordPath(rec.id), east.token, { revision: rec.revision, values: { merchantUrl: urlOf('edited') } }, 'PATCH')
        await website(east, 'edited.example.invalid')
        const watermark = () => accounts.findOne({ key: membership(east).key })
        const before = await until('account pass has a mark', async () => (await watermark()).markAt)
        const late = rawOrder(east, 'landed-late', 'late.example.invalid', new Date(+before - 90000))
        await orders.insertOne(late)
        await website(east, 'late.example.invalid')
        const newer = await create(east, urlOf('typed'))
        await until('later order advances row', async () => +(await lookup(east, 'typed.example.invalid')).newestOrderAt === +new Date(newer.updatedAt))
        const unchanged = await lookup(east, 'typed.example.invalid')
        assert.ok(+unchanged.newestOrderAt > +typed.newestOrderAt)
        await pause(2 * passMs)
        assert.deepEqual(await lookup(east, unchanged.host), unchanged, 'idle pass preserves row byte for byte')

        // Delay a single upsert with a MongoDB collection validator while an ordinary
        // import lands. Other hosts must progress during the failure, before the repair.
        const badHost = 'unwritable.example.invalid'
        await db.command({ collMod: rows.collectionName, validator: { host: { $ne: badHost } } })
        try {
          const bad = await create(east, 'https://' + badHost)
          const imported = Array.from({ length: 40 }, (_, i) => 'arriving-' + i + '.example.invalid')
          await importShop(east, imported)
          await until('concurrent import leaves no website behind', async () =>
            await rows.countDocuments({ ownerId: east._id, host: { $in: imported } }) === imported.length, 30000)
          const importedList = (await list(east)).records.filter(r => imported.includes(new URL(r.values.merchantUrl).hostname))
          assert.equal(importedList.length, imported.length)
          assert.ok(importedList.every(r => r.website?.text.includes('運営会社を調査中')))
          assert.equal(await lookup(east, badHost), null)
          assert.ok(+(await watermark()).markAt <= +new Date(bad.updatedAt), 'mark passed an unwritten order')
        } finally { await db.command({ collMod: rows.collectionName, validator: {} }) }
        await website(east, badHost)
      } finally { await db.command({ profile: 0 }) }
    })

    await check(10, async () => {
      const empty = await create(east, '')
      assert.match((await detail(east, empty)).website.text, /アドレスがありません/)
      for (const [label, options, expected, sellerText] of [
        ['own', {}, '自社販売', 'サイトの調査結果: 自社販売'],
        ['private', { kind: '個人が出品' }, '個人が出品', '個人の出品（サイトの調査結果）'],
        ['market', { kind: '出店者が販売' }, '出店者が販売', '未調査'],
        ['mixed', { kind: '出店者と個人' }, '出店者と個人', '未調査'],
        ['wrong-kind', { kind: '知らない種別' }, '', '販売者の種別を確認できませんでした'],
        ['context', { basisPage: 'context' }, '', '販売者の種別を確認できませんでした'],
        ['another', { basisPage: 'elsewhere', shopName: '架空の未掲載名' }, '', '販売者の種別を確認できませんでした']
      ]) {
        const address = urlOf(label), host = new URL(address).hostname
        const rec = await create(east, address)
        await website(east, host)
        assert.match((await detail(east, rec)).website.text, /運営会社を調査中/)
        const job = await claim()
        assert.equal(new URL(job.context.merchantUrl).hostname, host)
        assert.match((await detail(east, rec)).website.text, /運営会社を調査中/)
        assert.equal((await post(job, siteAnswer(job, options))).status, 200)
        const blocks = await detail(east, rec)
        assert.equal((await lookup(east, host)).kind || '', expected, 'kind from ' + label)
        for (const s of [host, legalName, number, '国税庁公表サイトを確認中']) assert.ok(blocks.website.text.includes(s), s)
        if (label === 'another') assert.doesNotMatch(JSON.stringify(blocks), /架空の未掲載名/, 'unverified site name reached the order')
        else assert.match(blocks.website.text, /架空商店/)
        if (sellerText === '未調査') {
          await until(label + ' seller lookup queued', async () => (await detail(east, rec)).sellers[0].status === '調査中')
        } else assert.ok(blocks.sellers[0].text.includes(sellerText), label + ' seller state')
        // A site that finished without a kind gives its product pages no lookup of their own.
        if (!expected) {
          await pause(2 * passMs)
          assert.equal(await rows.countDocuments({ ownerId: east._id, type: 'seller', host }), 0, label + ' seller lookup queued')
        }
        if (label === 'own') assert.ok(blocks.sellers[0].text.includes(legalName))
      }
      for (const [label, hasPage, state] of [['empty', true, '運営会社は見つかりませんでした'], ['failed', false, 'ページを読めませんでした']]) {
        const rec = await create(east, urlOf(label))
        await website(east, new URL(rec.values.merchantUrl).hostname)
        const job = await claim(), sources = hasPage ? [...job.sources, sourceFor(job)] : job.sources
        assert.equal((await post(job, { sources, report: blankReport() })).status, 200)
        assert.ok((await detail(east, rec)).website.text.includes(state))
      }
    })

    await check(11, async () => {
      const auction = 'https://auctions.yahoo.co.jp/jp/auction/TestA'
      for (const [address, expected, extra] of [
        [auction, '調査中', { 'ファイルの種類': 'オークション送金リスト', '出品者区分': 'STORE' }],
        [auction, '個人の出品（ファイルにSTORE表示なし）', { 'ファイルの種類': 'オークション送金リスト' }],
        ['https://jp.mercari.com/shops/product/Invented', '調査中'],
        ['https://jp.mercari.com/item/Invented', '個人の出品'],
        ['https://paypayfleamarket.yahoo.co.jp/item/Invented', '個人の出品'],
        ['https://item.fril.jp/Invented', '個人の出品']
      ]) {
        const rec = await create(east, address, { merchant: 'TestSeller' }, extra)
        await website(east, new URL(address).hostname)
        await until(address + ' ruling: ' + expected, async () => (await detail(east, rec)).sellers[0].text.includes(expected))
        if (expected === '個人の出品') assert.equal(await rows.countDocuments({ ownerId: east._id, type: 'seller', merchantUrl: address }), 0, 'private address queued for lookup')
      }
    })

    await check(12, async () => {
      const jstStart = Math.floor((Date.now() + 9 * 3600000) / 86400000) * 86400000 - 9 * 3600000
      const yesterday = new Date(jstStart - 1)
      const fail = async (id, code) => {
        const j = await mustClaim(id)
        if (code === 'worker_lost') {
          const expireLease = () => rows.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { leaseUntil: yesterday } })
          await expireLease()
          await mustClaim(id)
          await expireLease()
          assert.equal(await claim(), null)
          assert.equal((await row(id)).failure, code)
        } else {
          assert.equal((await post(j, { failed: true, diagnostic: { code } })).status, 200)
        }
      }
      const age = id => rows.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { finishedAt: yesterday } })
      const readyAgain = id => until('next JST day did not requeue ' + id, async () => (await row(id)).state === 'queued')
      // The retry rule waits 12 hours after a failure: 13 hours back, and before today's JST day so that the hour of the run does not matter.
      const overdue = id => rows.updateOne({ _id: new mongoose.Types.ObjectId(id) },
        { $set: { finishedAt: new Date(Math.min(Date.now() - 13 * 3600000, jstStart - 1)) } })
      const retried = async (id, n, label) => {
        await until(label + ' not searched again 12 hours later: retry ' + n, async () => (await row(id)).state === 'queued')
        assert.equal((await row(id)).retries, n, 'count of retry ' + n + ': ' + label)
      }
      const permanent = []
      const failSite = async (id, why) => {
        const j = await mustClaim(id)
        const result = await post(j, { sources: j.sources, report: why === 'result_refused' ? {} : blankReport() })
        assert.equal(result.status, why === 'result_refused' ? 400 : 200)
        assert.equal((await row(id)).failure, why)
        await overdue(id)
      }
      // A site whose search failed for a reason of its own is searched again 12 hours after each failure, three times, then stays failed.
      for (const why of ['page_unreadable', 'result_refused']) {
        const id = await queue(why.replace('_', '-'), 'website', new Date(), east)
        await failSite(id, why)
        for (const n of [1, 2, 3]) {
          await retried(id, n, 'failed site ' + why)
          await failSite(id, why)
        }
        permanent.push(id)
      }
      await pause(2 * passMs)
      for (const id of permanent) assert.equal((await row(id)).state, 'failed', 'failed lookup retried more than three times')
      for (const code of ['interpreter_failed', 'timed_out', 'worker_lost', 'delivery_failed']) {
        const id = await queue('retry-' + code.replace('_', '-'), 'website', new Date(), east)
        await fail(id, code)
        await rows.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { finishedAt: new Date(jstStart) } })
        await pause(2 * passMs)
        assert.equal((await row(id)).state, 'failed', 'no retry for a failure at JST midnight today')
        await age(id)
        await readyAgain(id)
        await fail(id, code)
        await age(id)
        await readyAgain(id)
        await fail(id, code)
        // Keep the four outage trials free of delivered results. Backdating a
        // later trial's first failure would otherwise place an earlier trial's
        // delivery inside its synthetic overnight interval.
        if (code !== 'delivery_failed') continue
        // A different account's row delivers between this failure and the next.
        const deliver = async n => {
          const otherId = await queue('delivered-' + n + '-' + code.replace('_', '-'), 'website', new Date(), west)
          const otherJob = await mustClaim(otherId)
          assert.equal((await post(otherJob, siteAnswer(otherJob, { invoice: '' }))).status, 200)
        }
        await deliver(0)
        await age(id)
        await readyAgain(id)
        await fail(id, code)
        assert.equal((await row(id)).retries, undefined, 'an outage retry was counted')
        // The outage rule has ended for this lookup. It follows the 12-hour rule from here: three counted
        // tries, each failing again after another delivery, then it stays failed.
        for (const n of [1, 2, 3]) {
          await overdue(id)
          await retried(id, n, 'stopped outage')
          await deliver(n)
          await fail(id, code)
        }
        await overdue(id)
        await pause(2 * passMs)
        assert.equal((await row(id)).state, 'failed', 'another delivered result stops repeated failure')
      }
      for (const id of permanent) assert.equal((await row(id)).state, 'failed', 'failed lookup retried more than three times')
    })

    await check(13, async () => {
      const rec = await create(east, urlOf('saved'), { supplierName: '保存した架空会社', invoiceNumber: 'T1234567800002' })
      const route = recordPath(rec.id), filter = { _id: new mongoose.Types.ObjectId(rec.id) }
      const stored = await orders.findOne(filter), before = await ok(route, east.token)
      // The ordinary endpoint, including all history and attachments, stays byte-identical.
      assert.deepEqual(before, rec)
      const sellerBefore = await detail(east, rec)
      assert.match(JSON.stringify(sellerBefore), /保存した架空会社/)
      await finishWebsite(east, 'saved.example.invalid')
      const blocks = await detail(east, rec)
      for (const s of ['この受付に保存された会社名・登録番号', '保存した架空会社', 'T1234567800002', legalName]) {
        assert.ok(JSON.stringify(blocks.sellers).includes(s), s)
      }
      assert.deepEqual(await orders.findOne(filter), stored)
      assert.deepEqual(await ok(route, east.token), before)
      const saved = await ok(route, east.token, { revision: rec.revision, values: { notes: '変更' } }, 'PATCH')
      const archived = await ok(route + '/archive', east.token, { revision: saved.revision, archived: true }, 'PUT')
      for (const view of [saved, archived]) {
        assert.deepEqual(Object.keys(view).sort(), Object.keys(before).sort())
        assert.equal(view.values.supplierName, '保存した架空会社')
        assert.equal(view.values.invoiceNumber, 'T1234567800002')
      }
      assert.equal(saved.revision, 2)
      assert.equal(archived.archived, true)
      assert.deepEqual(await ok(route, east.token), archived)
    })

    await check(14, async () => {
      const rec = await create(east, urlOf('visible'))
      await finishWebsite(east, 'visible.example.invalid')
      const route = recordPath(rec.id) + '/seller'
      const own = await ok(route, east.token)
      assert.equal((await call(route, west.token)).status, 404)
      assert.doesNotMatch(JSON.stringify([own, await list(east)]), new RegExp(secretSummary), 'customer received developer summary')
      const entry = await ok('developer/entries', developer.token, { userId: String(east._id), reason: 'Invented acceptance check' })
      assert.deepEqual(await ok(route, entry.token), own)
      const audit = col('financeintakelookuprequests'), entryAudit = col('developerentryrequests')
      const auditCount = () => audit.countDocuments()
      const query = 'developer/sites?ownerId=' + east._id
      const reasonPrefix = 'a'.repeat(500)
      await ok('developer/sites/retry', developer.token, { reason: reasonPrefix + 'b' })
      const recordedRequest = await audit.findOne({ actorId: developer._id, path: 'sites/retry' }, { sort: { _id: -1 } })
      assert.equal(recordedRequest.reason, reasonPrefix, 'developer audit reason is limited to 500 characters')
      for (const [path, body] of [[query, undefined], ['developer/sites/retry', { ownerId: String(east._id), reason: 'page_unreadable' }],
        ['developer/sites/pages/reread', { ownerId: String(east._id), reason: 'no_flag' }]]) {
        const beforeEntry = await entryAudit.countDocuments()
        assert.equal((await call(path, entry.token, body)).status, 403)
        assert.equal(await entryAudit.countDocuments(), beforeEntry + 1)
        const beforeRefusal = await auditCount()
        assert.equal((await call(path, east.token, body)).status, 403)
        assert.equal(await auditCount(), beforeRefusal + 1, 'record a refused signed-in request')
        const n = await auditCount()
        const developerAnswer = await ok(path, developer.token, body)
        assert.equal(await auditCount(), n + 1, 'one audit line per developer request')
        if (body === undefined) {
          assert.match(JSON.stringify(developerAnswer.rows), new RegExp(secretSummary))
          assert.equal(developerAnswer.worker.configured, true)
          assert.equal(developerAnswer.worker.intakeResearch, true)
          assert.ok(Date.parse(developerAnswer.lastPassAt))
          const account = developerAnswer.accounts.find(a => a.id === String(east._id))
          assert.ok(account && account.processed >= 1 && account.endedToday >= 1)
          const selected = await ok(query + '&lookupId=' + developerAnswer.rows[0].id, developer.token)
          assert.ok(selected.detail.report)
          assert.ok(selected.detail.sources.some(s => s.kind === 'web'))
          assert.equal((await call('developer/sites?ownerId=' + west._id + '&lookupId=' + selected.detail.id, developer.token)).status, 404)
        }
      }
      const failed = []
      for (const reason of ['page_unreadable', 'output_invalid']) {
        const id = await queue('repair-' + reason.replace('_', '-'), 'website', new Date(), east)
        assert.equal((await post(await mustClaim(id), { failed: true, diagnostic: { code: reason } })).status, 200)
        failed.push(id)
      }
      await ok('developer/sites/retry', developer.token, { ownerId: String(east._id), reason: 'page_unreadable' })
      assert.equal((await row(failed[0])).state, 'queued')
      assert.equal((await row(failed[1])).state, 'failed')
      const westFailure = await queue('other-repair', 'website', new Date(), west)
      await post(await mustClaim(westFailure), { failed: true, diagnostic: { code: 'output_invalid' } })
      const removed = await queue('removed-repair', 'website', new Date(), west)
      await post(await mustClaim(removed), { failed: true, diagnostic: { code: 'evidence_invalid' } })
      const repaired = await ok('developer/sites/retry', developer.token, { reason: 'output_invalid' })
      assert.equal(repaired.queued, 2, 'one named reason across the listed accounts')
      assert.equal((await row(failed[1])).state, 'queued')
      assert.equal((await row(westFailure)).state, 'queued')
      assert.equal((await row(removed)).state, 'failed')
      await accounts.deleteOne({ key: membership(west).key })
      const ignored = await ok('developer/sites/retry', developer.token, { reason: 'evidence_invalid' })
      assert.equal(ignored.queued, 0)
      assert.equal((await row(removed)).state, 'failed', 'never repair an account off the list')
    })

    await check(15, async () => {
      const unit = await promisify(execFile)(process.execPath, ['--test', '--test-reporter=tap', 'scripts/finance-intake-sellers.test.mjs'],
        { cwd: root, env, windowsHide: true }).catch(error => {
          throw Error('seller rules unit failed: ' + (error.stdout.match(/(?:ERR_MODULE_NOT_FOUND|not ok [^\r\n]+)/) || [error.message])[0])
        })
      assert.match(unit.stdout, /# fail 0\b/)
      assert.match(unit.stdout, /# skipped 0\b/)
      assert.match(unit.stdout, /# pass [1-9]/)
    })

    await check(16, async () => {
      const db = mongoose.connection.db
      // Confirm the detail endpoint before the large setup so a missing route is reported directly.
      await detail(east, await create(east, ''))
      await accounts.deleteMany({ key: { $in: [membership(east).key, membership(west).key] } })
      for (const [user, count] of [[east, 5000], [west, 20000]]) {
        await orders.deleteMany({ ownerId: user._id })
        const stamp = Date.now() - 86400000
        let oldest
        for (let offset = 0; offset < count; offset += 500) {
          const chunk = Array.from({ length: 500 }, (_, j) => {
            const i = offset + j, host = 'volume-' + (i === count - 1 ? 'last' : i % 101) + '.example.invalid'
            return rawOrder(user, 'order-' + i, host, new Date(stamp + i))
          })
          oldest ??= chunk[0]
          await orders.insertMany(chunk)
        }
        await accounts.insertOne(membership(user))
        await until('pass reaches order ' + count, () => lookup(user, 'volume-last.example.invalid'), 240000)
        assert.equal(await rows.countDocuments({ ownerId: user._id, type: 'website' }), 102)
        assert.match((await detail(user, { id: String(oldest._id) })).website.text, /運営会社を調査中/)
        const namespaces = [rows, evidence, pages].map(c => db.databaseName + '.' + c.collectionName)
        await db.command({ profile: 2, filter: { op: 'query', ns: { $in: namespaces } } })
        let listed
        try {
          const since = new Date()
          listed = await list(user)
          const reads = await col('system.profile').find({ ts: { $gte: since }, op: 'query', ns: { $in: namespaces } }).toArray()
          assert.equal(reads.filter(r => r.ns === namespaces[1]).length, 0, 'list read captured pages')
          const accountReads = reads.filter(r => r.ns === namespaces[0])
          // The independent timer checks for newly finished websites even on an idle
          // account. Distinguish that exact query while counting all other lookup reads.
          const releaseScan = r => r.command.filter?.type === 'website' &&
            JSON.stringify(r.command.filter.$expr || null).includes('sellersScannedAt') && r.command.projection?.finishedAt === 1
          const taxScan = r => r.command.projection?.evidenceRevision === 1 &&
            r.command.filter?.$or?.some(part => part['shown.number']?.$gt === '')
          // The same timer reads the lookups that are due for another try: failed ones, and finished sellers without a company.
          const retryScan = r => r.command.filter?.state?.$in?.join() === 'failed,ready' && r.command.projection?.retries === 1
          const lookupReads = accountReads.filter(r => !releaseScan(r) && !taxScan(r) && !retryScan(r))
          console.log('Volume profile: ' + accountReads.length + ' account reads, ' + (accountReads.length - lookupReads.length) +
            ' website completion scans, ' + lookupReads.length + ' list reads')
          assert.equal(lookupReads.length, 1, 'one lookup collection read for 5000 orders')
          // MongoDB replaces the recorded command with $truncated when the $in
          // contains thousands of per-item keys. Its profiler predicate sees the
          // full command before truncation. Repeat the list with that predicate.
          await db.command({ profile: 2, filter: { op: 'query', ns: namespaces[0], 'command.projection.shown': 1,
            'command.projection.report': { $exists: false }, 'command.projection.kind': 1, 'command.filter.ownerId': user._id } })
          const verifySince = new Date()
          await list(user)
          const projected = await col('system.profile').find({ ts: { $gte: verifySince }, op: 'query', ns: namespaces[0] }).toArray()
          const sameRead = projected.filter(r => r.planCacheShapeHash === lookupReads[0].planCacheShapeHash &&
            r.queryHash === lookupReads[0].queryHash && r.nreturned === lookupReads[0].nreturned)
          assert.equal(sameRead.length, 1, 'list selects display fields and excludes raw reports')
        } finally { await db.command({ profile: 0 }) }
        assert.equal(listed.records.length, Math.min(5000, count))
        assert.ok(listed.records.every(r => r.website && r.sellers.length))
        console.log('Volume: ' + count + ' orders scanned, ' + listed.records.length + ' listed, oldest detail read; no captured pages queried')
      }
      for (const user of [east, west]) {
        const scope = 'developer/sites?ownerId=' + user._id + '&pageSize=20&page='
        const a = await ok(scope + '1', developer.token), b = await ok(scope + '2', developer.token)
        assert.deepEqual([a.rows.length, b.rows.length], [20, 20])
        assert.equal(new Set([...a.rows, ...b.rows].map(r => r.id)).size, 40)
      }
    })

    await check(17, async () => {
      const rec = await create(listed, urlOf('searchable'), { purchaseDate: '2024-01-15' },
        { 'ファイルの種類': '注文シート', '商品URL（全件）': [urlOf('searchable'), urlOf('searchable') + '/two'].join('\n') })
      await finishWebsite(listed, 'searchable.example.invalid', { taxPage: taxCapture() })
      const pending = await create(listed, urlOf('pending'))
      await website(listed, 'pending.example.invalid')
      await ok('finance-chat/worker/heartbeat', other.token, {})
      const workspace = 'finance-chat/workspace'
      const ask = async (context, text = '購入先を確認してください') => {
        const view = await ok(workspace, listed.token)
        await ok(workspace, listed.token, { requestId: crypto.randomUUID(), chatRevision: view.conversation?.revision || 0,
          text, context })
        return (await ok('finance-chat/worker/workspace-claim', other.token, {})).job
      }
      const job = await ask({ page: 'intake', recordId: rec.id })
      assert.equal(job.tools.filter(t => t.name.includes('intake')).length, 15, 'Navi intake tool count')
      const action = (job, name, args = {}) => call('finance-chat/worker/workspace/' + job.id + '/actions', other.token, { lease: job.lease, name, args, slot: 1 })
      const byId = await action(job, 'get_intake_record')
      const byName = await action(job, 'list_intake_records', { search: legalName })
      assert.equal(byId.status, 200)
      assert.equal(byName.status, 200)
      assert.equal(byName.data.result.records.length, 1, 'Navi list search by website company')
      for (const result of [job.context.facts.intakeRecord, byId.data.result, byName.data.result.records[0]]) {
        assert.match(result.website.text, new RegExp(legalName))
        assert.match(result.sellers[0].text, /サイトの調査結果: 自社販売/)
        assert.doesNotMatch(JSON.stringify(result), new RegExp(secretSummary))
      }
      await ok('finance-chat/worker/workspace/' + job.id + '/result', other.token, { lease: job.lease,
        proposal: { kind: 'unclear', summary: '受付を読みました。', patch: {}, quotes: {} } })
      const noOrder = await ask({ page: 'intake' })
      assert.equal((await action(noOrder, 'get_intake_record')).status, 400)
      await ok('finance-chat/worker/workspace/' + noOrder.id + '/result', other.token, { lease: noOrder.lease,
        proposal: { kind: 'unclear', summary: '受付を選択してください。', patch: {}, quotes: {} } })

      // Launch a new headless browser with this test's own new profile, as the
      // developer integration does. A collector profile and its process probe
      // are unnecessary for the owned loopback app.
      const executablePath = [process.env.PUPPETEER_EXECUTABLE_PATH, process.env.ProgramFiles,
        process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean)
        .map(p => p.endsWith('.exe') ? p : path.join(p, 'Google/Chrome/Application/chrome.exe')).find(p => fs.existsSync(p))
      assert.ok(executablePath, 'installed headless Chrome')
      const browser = await require('puppeteer-core').launch({ executablePath, headless: true, pipe: true,
        userDataDir: path.join(directory, 'lookup-profile'), args: ['--no-first-run', '--no-default-browser-check', '--disable-extensions'] })
      try {
        async function localPage() {
          const tab = await browser.newPage()
          await tab.setRequestInterception(true)
          tab.on('request', req => {
            const url = new URL(req.url())
            if (url.origin === origin || url.protocol === 'data:' || url.protocol === 'blob:') req.continue()
            else req.abort()
          })
          return tab
        }
        const page = await localPage()
        async function signIn(user) {
          await page.goto(origin + '/login', { waitUntil: 'networkidle2' })
          await page.evaluate(session => localStorage.setItem('ohmyfinance_session', JSON.stringify(session)), {
            sessionId: 'test-' + crypto.randomUUID(), tokens: { accessToken: user.token }, user: { _id: String(user._id), email: user.email }, organizations: []
          })
        }
        async function inspect(selector, label, width) {
          const section = await page.waitForSelector(selector, { visible: true })
          await section.evaluate(el => {
            el.scrollIntoView({ block: 'start', behavior: 'instant' })
            const header = document.querySelector('[data-app-header]').getBoundingClientRect()
            window.scrollBy({ top: Math.min(0, el.getBoundingClientRect().top - header.bottom - 8), behavior: 'instant' })
          })
          const box = await section.boundingBox()
          assert.ok(box && box.width > 0 && box.x >= 0 && box.x + box.width <= width + 1, label + ' fits the viewport')
          assert.ok(await section.evaluate(el => {
            const r = el.getBoundingClientRect()
            return el.contains(document.elementFromPoint(r.left + 12, r.top + 12))
          }), label + ' is visible below the fixed navigation')
          if (process.env.OMF_LOOKUPS_SCREENSHOTS) {
            await fsp.mkdir(process.env.OMF_LOOKUPS_SCREENSHOTS, { recursive: true })
            const clip = await section.evaluate(el => {
              const r = el.getBoundingClientRect()
              return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: Math.min(r.height, innerHeight - r.top) }
            })
            await page.screenshot({ clip, path: path.join(process.env.OMF_LOOKUPS_SCREENSHOTS, label + '-' + width + '.png') })
          }
        }
        await signIn(listed)
        await page.setViewport({ width: 1365, height: 900 })
        await page.goto(origin + '/intake', { waitUntil: 'networkidle2' })
        await page.waitForSelector('[data-record]')
        await inspect('[data-record="' + rec.id + '"] [data-order-parties]', 'intake-row', 1365)
        for (const [term, match] of [[legalName, true], ['運営会社を調査中', false]]) {
          await page.$eval('input[type=search]', (input, term) => { input.value = term; input.dispatchEvent(new Event('input', { bubbles: true })) }, term)
          await until('list search for ' + term, () => page.evaluate(({ id, match }) => {
            const records = [...document.querySelectorAll('[data-record]')]
            return records.length === 1 && (records[0].dataset.record === id) === match
          }, { id: rec.id, match }))
        }
        // Leave the list filtered by the pending state and the pending order open.
        // Only the simulated worker acts after this point. Both tabs must refresh.
        const pendingTab = await localPage()
        await pendingTab.goto(origin + '/intake/' + pending.id, { waitUntil: 'networkidle2' })
        const pendingSelector = '[data-record="' + pending.id + '"]'
        const pendingBlock = await pendingTab.waitForSelector('[data-order-parties]', { visible: true })
        assert.match(await pendingBlock.evaluate(el => el.innerText), /運営会社を調査中/)
        assert.ok(await page.$(pendingSelector), 'pending order visible in the filtered list')
        const newCompany = '架空の更新確認株式会社'
        await finishWebsite(listed, 'pending.example.invalid', { company: newCompany })
        // A background tab need not paint an animation frame after a DOM update.
        // Observe changes to both documents, including the list in the background.
        await Promise.all([
          pendingTab.waitForFunction(company => document.querySelector('[data-order-parties]')?.textContent.includes(company),
            { polling: 'mutation', timeout: 90000 }, newCompany),
          page.waitForFunction(selector => !document.querySelector(selector),
            { polling: 'mutation', timeout: 90000 }, pendingSelector)
        ]).catch(async error => {
          const listedRow = await page.evaluate(selector => document.querySelector(selector)?.textContent, pendingSelector)
          const detailText = await pendingBlock.evaluate(el => el.textContent)
          throw Error('Open-page refresh: list still pending=' + !!listedRow + ', order shows delivery=' +
            detailText.includes(newCompany) + ' (' + error.message + ')')
        })
        assert.equal(pendingTab.url(), origin + '/intake/' + pending.id)
        assert.equal(page.url(), origin + '/intake')
        await pendingTab.close()
        console.log('Open order showed the delivered company and the filtered list removed its pending row on their regular timers')
        await page.goto(origin + '/intake/' + rec.id, { waitUntil: 'networkidle2' })
        const parties = await page.waitForSelector('[data-order-parties]', { visible: true })
        const display = await parties.evaluate(el => el.innerText)
        assert.deepEqual(await parties.$$eval('h3', headings => headings.map(h => h.innerText)),
          ['購入サイト', '販売者 1', '販売者 2'], 'multi-link seller headings include the space before each number')
        for (const s of ['購入サイトと販売者', legalName, number, '購入日（2024-01-15）に登録あり', taxSource, 'サイトの調査結果: 自社販売']) assert.ok(display.includes(s), s)
        assert.ok(!display.includes(secretSummary))
        for (const width of [1365, 390]) {
          await page.setViewport({ width, height: 900 })
          await inspect('[data-order-parties]', 'intake-detail', width)
        }
        await pages.insertOne({ key: hash(JSON.stringify([String(listed._id), 'auctions.yahoo.co.jp', 'DisplayTest'])),
          ownerId: listed._id, auctionId: 'DisplayTest', newestOrderAt: new Date(), state: 'unreadable', reason: 'no_flag' })
        await ok('finance-chat/worker/heartbeat', other.token, {})
        const edit = await ask({ page: 'intake', recordId: rec.id }, 'このサイトの種類を自社販売に訂正してください。')
        const fresh = (await action(edit, 'get_intake_record')).data.result.website
        const corrected = await action(edit, 'correct_intake_party', { block: 'website', change: 'kind', kind: '自社販売',
          lookupKey: fresh.lookupKey, revision: fresh.revision })
        assert.equal(corrected.data.receipt?.state, 'done', 'customer correction for the developer detail')
        await signIn(developer)
        await page.goto(origin + '/developer', { waitUntil: 'networkidle2' })
        const lookupId = (await lookup(listed, 'searchable.example.invalid'))._id
        const button = await page.waitForSelector('[data-lookup-id="' + lookupId + '"] button', { visible: true })
        await button.focus()
        await page.keyboard.press('Enter')
        await page.waitForSelector('[data-site-detail]', { visible: true })
        assert.match(await page.$eval('[data-site-detail]', el => el.innerText), new RegExp(secretSummary))
        const correctionText = await page.$eval('[data-site-detail]', el => el.innerText)
        assert.match(correctionText, /お客様の訂正 ·\s*自社販売/)
        assert.ok(correctionText.includes('訂正前 ·') && correctionText.includes(legalName), 'developer sees prior display')
        assert.ok(correctionText.includes('listed-east') && correctionText.includes(corrected.data.receipt.operationId), 'developer sees the account and operation')
        const taxCounts = '[data-tax-counts="' + listed._id + '"]'
        assert.match(await page.$eval(taxCounts, el => el.innerText), /確認済み 1 件/)
        for (const width of [390, 1365]) {
          await page.setViewport({ width, height: 900 })
          await inspect('[data-developer-sites]', 'developer-sites', width)
          await inspect('[data-auction-counts]', 'developer-auction-counts', width)
          await inspect(taxCounts, 'developer-tax-counts', width)
          await inspect('[data-site-detail]', 'developer-correction', width)
        }
        const reread = await page.waitForSelector('[data-reread="no_flag"]', { visible: true })
        assert.match(await reread.evaluate(el => el.innerText), /1 件のページをもう一度読む/)
        await reread.focus()
        await page.keyboard.press('Enter')
        await page.waitForFunction(() => document.body.innerText.includes('1 件のページを確認待ちに戻しました。'))
        await until('keyboard reread did not reach page reader', async () =>
          (await pages.findOne({ ownerId: listed._id, auctionId: 'DisplayTest' }))?.reason === 'missing')
        console.log('Browser: list search, order blocks and developer evidence at 390 and 1365 pixels')
      } finally { await browser.close() }
    })

    await check(18, async () => {
      for (const [index, kind] of ['出店者が販売', '出店者と個人', ''].entries()) {
        const host = 'market' + index + '.example.invalid'
        const links = ['a', 'b'].map(id => 'https://' + host + '/' + id)
        await importShop(east, [host, host])
        await importSheet(east, links)
        const site = await website(east, host)
        // These orders can be months behind the overlap when the worker eventually finishes.
        const old = new Date(Date.now() - 86400000)
        await orders.updateMany({ ownerId: east._id, 'values.merchantUrl': { $regex: host } }, { $set: { updatedAt: old } })
        assert.equal(await rows.countDocuments({ ownerId: east._id, type: 'seller', host }), 0)
        const job = await mustClaim(String(site._id))
        assert.equal((await post(job, siteAnswer(job, { kind }))).status, 200)
        // Only a site whose shops sell for themselves gives each product page a lookup. A site
        // that finished without a kind keeps its items waiting.
        if (kind) {
          for (const address of [...links, 'https://' + host + '/items/0', 'https://' + host + '/items/1']) {
            assert.equal((await awaitSeller(east, address)).merchantUrl, address)
          }
        } else await pause(2 * passMs)
        assert.equal(await rows.countDocuments({ ownerId: east._id, host, type: 'seller' }), kind ? 4 : 0,
          'seller lookups of a site whose kind is ' + (kind || 'unknown'))
        // Each iteration is a distinct file import even though the sheet uses the same order number.
        await orders.deleteMany({ ownerId: east._id })
      }
      for (const [id, merchant, mark] of [['StoreA', 'Store', 'STORE'], ['StoreB', 'store', 'STORE'],
        ['StoreC', 'Ｓｔｏｒｅ', 'STORE'], ['PrivateA', 'Person', '']]) {
        await create(east, auctionUrl(id), { merchant }, auctionExtra(mark))
      }
      await awaitSeller(east, 'seller-id:Store')
      await awaitSeller(east, 'seller-id:store')
      await pause(passMs * 2)
      assert.equal(await sellerRow(east, 'seller-id:Person'), null, 'unmarked auction sent to worker')
      assert.equal(await rows.countDocuments({ ownerId: east._id, host: 'auctions.yahoo.co.jp', type: 'seller' }), 2)
    })

    await check(19, async () => {
      const host = 'sellers.example.invalid'
      const address = n => 'https://' + host + '/offer/' + n
      const first = await create(east, address(0), { merchant: legalName })
      await finishWebsite(east, host, { kind: '出店者が販売' })
      const external = 'source.example.invalid', privatePath = '/detail?invented=hidden'
      const cases = [
        ['own', 'サイト運営会社と同じ登録番号です'], ['name', 'サイト運営会社と同じ会社名です'],
        ['external', '販売ページとは別のサイト（' + external + '）の記載です'], ['ordinary', '登録番号の記載なし'],
        ['context', '会社情報は見つかりませんでした'], ['個人', '個人の出品（販売ページの調査結果'],
        ['特定できない', 'このページでは販売者を特定できません'], ['no-company', '会社情報は見つかりませんでした'],
        ['no-page', '調査できませんでした（ページを読めませんでした）'], ['unknown-failure', '調査できませんでした']
      ]
      for (const [i, [mode, expected]] of cases.entries()) {
        const rec = i ? await create(east, address(i), { merchant: legalName }) : first
        const seller = await awaitSeller(east, address(i))
        const job = await mustClaim(String(seller._id))
        const company = ['ordinary', 'external'].includes(mode) ? '架空販売株式会社' : legalName
        const invoice = mode === 'own' ? number : ''
        const page = captured(mode === 'external' ? 'https://' + external + privatePath : address(i), [company, invoice, '販売の説明'].join(' '))
        const sources = ['no-page', 'context'].includes(mode) ? job.sources : [...job.sources, page]
        if (mode === 'own') sources.push(taxCapture())
        const report = blankReport()
        if (['own', 'name', 'external', 'ordinary', 'context'].includes(mode)) {
          report.supplier = { shopName: '架空売店', legalName: company, invoiceNumber: invoice,
            citations: [{ sourceId: mode === 'context' ? job.sources[0].id : page.id, quote: mode === 'context' ? company : page.text }] }
        } else if (['個人', '特定できない'].includes(mode)) {
          report.findings.push({ field: 'companyInfo', basis: 'reasoned', valueJson: JSON.stringify(mode), reason: '掲載内容',
            citations: [{ sourceId: page.id, quote: '販売の説明' }] })
        }
        const inventedFailure = 'Worker private invented message'
        assert.equal((await post(job, mode === 'unknown-failure' ?
          { failed: true, error: inventedFailure, diagnostic: { code: 'unknown-test', message: inventedFailure } } : { sources, report })).status, 200)
        const block = (await detail(east, rec)).sellers[0]
        assert.ok(block.text.includes(expected), mode + ' missing ' + expected)
        if (mode === 'context') assert.ok(!block.company, 'company from job context shown')
        if (mode === 'ordinary') assert.equal(block.company, company)
        if (mode === 'own') assert.deepEqual([block.number, block.company, block.sources], [number, legalName, [address(i)]])
        if (mode === 'external') {
          assert.deepEqual(block.sources, [external], 'another site exposed its full address')
          assert.ok(!JSON.stringify(block).includes(privatePath))
        }
        if (mode === 'unknown-failure') {
          assert.equal(block.status, expected)
          assert.ok(!JSON.stringify(block).includes(inventedFailure), 'worker failure prose exposed')
        }
      }
      // The second account takes the site and its kind from the one store of known numbers. A seller
      // the first account found without a number is not in the store: the second account searches it
      // for itself and never reads the first account's row.
      const shared = address('shared'), sharedCompany = '架空販売株式会社'
      await create(east, shared, { merchant: legalName })
      const eastJob = await mustClaim(String((await awaitSeller(east, shared))._id))
      const sharedPage = captured(shared, sharedCompany + ' 販売の説明')
      assert.equal((await post(eastJob, { sources: [...eastJob.sources, sharedPage], report: { ...blankReport(),
        supplier: { shopName: '架空売店', legalName: sharedCompany, invoiceNumber: '', citations: [{ sourceId: sharedPage.id, quote: sharedPage.text }] } } })).status, 200)
      const otherOrder = await create(west, shared)
      await awaitSeller(west, shared)
      assert.equal(await lookup(west, host), null, 'second account searched a site the store already knows')
      assert.equal((await detail(west, otherOrder)).sellers[0].status, '調査中', 'another account read the delivered seller')
      assert.equal((await list(west)).records[0].sellers[0].status, '調査中', 'list read another account seller')
    })

    await check(20, async () => {
      const add = (id, merchant = 'DemoSeller') => create(east, auctionUrl(id), { merchant, purchaseDate: '2024-01-15' }, auctionExtra('STORE'))
      const first = await add('First')
      await finishWebsite(east, 'auctions.yahoo.co.jp', { taxPage: taxCapture() })
      const r = await awaitSeller(east, 'seller-id:DemoSeller')
      const id = String(r._id)
      const revisions = []
      for (const label of ['First', 'Second', 'Third']) {
        if (label !== 'First') {
          await add(label)
          await until('newer order did not requeue failed seller', async () => (await row(id)).state === 'queued')
        }
        const job = await mustClaim(id)
        assert.equal(job.context.merchantUrl, auctionUrl(label))
        if (label !== 'First') assert.match((await detail(east, first)).sellers[0].text, /ページを読めませんでした/, 'previous display while rerunning')
        const result = label === 'Third' ? siteAnswer(job, { kind: '事業者' }) : { sources: job.sources, report: blankReport() }
        if (label === 'Third') result.sources.push(taxCapture())
        assert.equal((await post(job, result)).status, 200)
        revisions.push((await row(id)).evidenceRevision)
        if (label === 'First') {
          const archived = await ok(recordPath(first.id) + '/archive', east.token, { revision: first.revision, archived: true }, 'PUT')
          await until('archived order was scanned', async () => (await accounts.findOne(membership(east))).markAt > new Date(archived.updatedAt))
          assert.equal((await row(id)).state, 'failed', 'archiving an existing order requeued its failed seller')
        }
      }
      const retained = await evidence.find({ lookupId: r._id }).sort({ revision: 1 }).toArray()
      assert.deepEqual(retained.map(e => e.revision), revisions.slice(-2))
      await until('seller capture read on the scheduled pass', async () =>
        (await detail(east, first)).sellers[0].registryLine.includes('購入日（2024-01-15）に登録あり'))
      await add('Fourth')
      const otherOrder = await add('NoCompany', 'OtherSeller')
      const otherSeller = await awaitSeller(east, 'seller-id:OtherSeller')
      const job = await mustClaim(String(otherSeller._id))
      await post(job, { sources: [...job.sources, sourceFor(job)], report: blankReport() })
      assert.match((await detail(east, otherOrder)).sellers[0].text, /会社情報は見つかりませんでした/)
      await add('AnotherItem', 'OtherSeller')
      await until('newest seller address did not move', async () => (await row(String(otherSeller._id))).merchantUrl === auctionUrl('AnotherItem'))
      assert.equal((await row(id)).merchantUrl, auctionUrl('Fourth'))
      assert.equal(await claim(), null, 'completed sellers must not be claimed for a new address')

      await add('Waiting', 'WaitingSeller')
      await awaitSeller(east, 'seller-id:WaitingSeller')
      const edited = await ok(recordPath(otherOrder.id), east.token, { revision: otherOrder.revision,
        values: { merchant: 'EditedSeller' } }, 'PATCH')
      const editedSeller = await awaitSeller(east, 'seller-id:EditedSeller')
      assert.equal(+editedSeller.newestOrderAt, +new Date(edited.updatedAt), 'new seller must rank by the edited order’s last write')
      await mustClaim(String(editedSeller._id))
    })

    await check(21, async () => {
      const unit = await promisify(execFile)(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern=lookups:21',
        'scripts/finance-intake-sellers.test.mjs'], { cwd: root, env, windowsHide: true })
        .catch(e => { throw Error((e.stdout.match(/not ok [^\r\n]+/) || [e.message])[0]) })
      assert.match(unit.stdout, /# pass 2\b/)
      assert.match(unit.stdout, /# fail 0\b/)
    })

    await check(22, async () => {
      requests.length = 0
      const ids = ['StoreOne', 'StoreTwo', 'PrivateOne', 'Gone', 'Moved']
      const history = id => requests.filter(r => r.url === '/jp/auction/' + id)
      let released = false
      const waiting = []
      const respond = (id, send) => responses.set(id, res => {
        if (released) send(res)
        else waiting.push(() => send(res))
      })
      for (const id of ids) respond(id, res => {
        res.setHeader('set-cookie', 'fixture=unused')
        if (id === 'Moved') res.writeHead(302, { location: '/redirect-target' }).end()
        else res.writeHead(id === 'Gone' ? 404 : 200).end(auctionHtml(id, id !== 'PrivateOne'))
      })
      const count = () => pages.countDocuments({ ownerId: east._id })
      const page = id => pages.findOne({ ownerId: east._id, auctionId: id })
      const release = () => { released = true; for (const send of waiting.splice(0)) send() }
      const waitRead = id => until('auction outcome missing for ' + id, async () => (await page(id))?.day)
      try {
        await importSheet(unlisted, ids.map(auctionUrl))
        await pause(2 * passMs)
        assert.equal(requests.length, 0, 'unlisted account made an auction request')
        assert.equal((await importSheet(east, ids.map(auctionUrl))).batch.counts.new, 1)
        await until('import wrote no auction page rows', async () => await count() === 5)
        const record = (await list(east)).records[0]
        const pending = await detail(east, record)
        assert.deepEqual(pending.sellers.map(b => b.status), ids.map(() => 'オークションページを確認中'))
        assert.equal(await rows.countDocuments({ ownerId: east._id, type: 'seller' }), 0, 'auction queued before reading its page')
        release()
        for (const id of ids) await waitRead(id)
        const seller = await awaitSeller(east, 'seller-id:DemoStore')
        assert.equal(await rows.countDocuments({ ownerId: east._id, type: 'seller' }), 1, 'unread auction queued for lookup')
        const blocks = (await detail(east, record)).sellers
        assert.deepEqual(blocks.slice(0, 2).map(b => b.status), ['調査中', '調査中'])
        assert.match(blocks[2].text, /個人の出品（オークションページで確認・\d{4}-\d\d-\d\d）/)
        assert.match(blocks[3].text, /ページがありません/)
        assert.ok(!requests.some(r => r.url === '/redirect-target'), 'reader followed a redirect')
        assert.match(blocks[4].text, /ページを読めませんでした/)
        assert.deepEqual(requests.map(r => r.url).sort(), ids.map(id => '/jp/auction/' + id).sort())
        assert.ok(requests.every(r => r.method === 'GET' && !r.cookie && r.agent === 'OhMyFinance supplier research'))
        for (const [id, html] of [['NoFlag', '<p>ended</p>'], ['WrongId', auctionHtml('Different', true)]]) {
          responses.set(id, res => res.end(html))
          const rec = await create(east, auctionUrl(id))
          await waitRead(id)
          assert.match((await detail(east, rec)).sellers[0].text, /ページにストア表示がありません/, 'reader accepted missing flag or different auction ID')
        }
        const stats = (await ok('developer/sites', developer.token)).accounts.find(a => a.id === String(east._id))
        const counts = Object.fromEntries(stats.auctionPages.map(p => [p.reason || p.state, p.count]))
        assert.deepEqual(counts, { store: 2, private: 1, missing: 1, http_302: 1, no_flag: 2 }, 'auction counts by account and outcome')
        assert.equal((await page('Gone')).status, 404)
        assert.equal((await page('Moved')).status, 302)
        await create(east, auctionUrl('ListOnly'), { merchant: 'DemoStore' }, auctionExtra('STORE'))
        await until('store row did not share auction and file seller ID', async () => (await row(String(seller._id))).merchantUrl === auctionUrl('ListOnly'))
        assert.equal(history('ListOnly').length, 0)
        await finishWebsite(east, 'auctions.yahoo.co.jp', { taxPage: taxCapture() })
        const failedStore = await mustClaim(String(seller._id))
        assert.equal((await post(failedStore, { sources: failedStore.sources, report: blankReport() })).status, 200)
        // The last-written order is an edit to an old order. Its new page identifies the same failed store.
        const group = ['Oldest', 'Older', 'Refused', 'Newest']
        const marks = new Map()
        const stamp = Date.now() - 250
        for (const id of group) responses.set(id, async res => {
          marks.set(id, +(await accounts.findOne(membership(east))).markAt)
          if (id === 'Refused' && history(id).length === 1) res.writeHead(403).end()
          else res.end(auctionHtml(id, id === 'Newest'))
        })
        const rawAuction = (id, i) => {
          const rec = rawOrder(east, id, 'unused.example.invalid', new Date(stamp + i))
          rec.values.merchantUrl = auctionUrl(id)
          return rec
        }
        const pendingOrders = group.map(rawAuction)
        pendingOrders[3].createdAt = new Date(stamp - 30 * 86400000)
        const samePage = rawAuction('SamePage', -1)
        samePage.createdAt = new Date(+pendingOrders[3].createdAt + 1)
        samePage.values.merchantUrl = auctionUrl('Newest')
        await orders.insertMany([samePage, ...pendingOrders])
        for (const id of group) await waitRead(id)
        assert.deepEqual(requests.filter(r => group.includes(r.url.split('/').at(-1))).map(r => r.url.split('/').at(-1)),
          [...group].reverse(), 'new auction pages must be read in order of last write')
        assert.equal((await row(String(seller._id))).state, 'failed', 'reading an edited order’s new page requeued its failed seller')
        assert.ok(marks.get('Older') > marks.get('Refused'), 'continued the same pass after 403')
        assert.match((await detail(east, { id: String((await orders.findOne({ ownerId: east._id, key: 'Refused' }))._id) })).sellers[0].text, /次回の定期処理でもう一度読みます/)
        assert.equal(history('Refused').length, 1)
        await pages.updateMany({ ownerId: east._id, auctionId: { $in: ['Gone', 'Refused'] } }, { $set: { day: '2000-01-01' } })
        await until('refused page never read on next JST day', async () => (await page('Refused')).state === 'private')
        assert.equal(history('Gone').length, 1)
        const repair = 'developer/sites/pages/reread'
        assert.equal((await call(repair, east.token, { reason: 'no_flag' })).status, 403)
        assert.equal((await ok(repair, developer.token, { ownerId: String(east._id), reason: 'no_flag' })).queued, 2)
        await until('repair did not reread both chosen pages', () => history('NoFlag').length === 2 && history('WrongId').length === 2)
        assert.deepEqual(['Gone', 'Moved', 'StoreOne', 'PrivateOne'].map(id => history(id).length), [1, 1, 1, 1])
        // More paused requests than a whole interval. A new order appears while the step runs.
        const backlog = Array.from({ length: 14 }, (_, i) => 'Backlog' + i)
        let added = false, newOrderSeen = false
        for (const id of backlog) responses.set(id, async res => {
          if (!added) {
            added = true
            await create(east, urlOf('during-pages'))
          } else if (await lookup(east, 'during-pages.example.invalid')) newOrderSeen = true
          res.end(auctionHtml(id, false))
        })
        await orders.insertMany(backlog.map(rawAuction))
        for (const id of backlog) await waitRead(id)
        assert.ok(newOrderSeen, 'page backlog delayed all new orders')
        const times = requests.filter(r => backlog.includes(r.url.split('/').at(-1))).map(r => r.at)
        assert.ok(times.slice(1).every((at, i) => at - times[i] >= auctionPause - 2), 'auction pause was shortened')
        assert.equal(await pages.countDocuments({ ownerId: unlisted._id }), 0)
        // Keep the first request pending through the page step's deadline. Observe the
        // actual scan checkpoints either side of it, independently of client polling.
        let firstMark
        responses.set('Deadline', async res => {
          if (firstMark) return res.end(auctionHtml('Deadline', false))
          firstMark = +(await accounts.findOne(membership(east))).markAt
        })
        await create(east, auctionUrl('Deadline'))
        await until('auction deadline request started', () => firstMark)
        const nextMark = await until('next order scan after auction deadline', async () => {
          const mark = +(await accounts.findOne(membership(east))).markAt
          return mark > firstMark && mark
        })
        assert.ok(nextMark - firstMark < passMs * 1.75, 'auction deadline skipped the next scan: ' + (nextMark - firstMark) + 'ms')
      } finally { release() }
    })

    await check(23, async () => {
      const unit = await promisify(execFile)(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern=lookups:23',
        'scripts/finance-intake-sellers.test.mjs'], { cwd: root, env, windowsHide: true })
        .catch(e => { throw Error((e.stdout.match(/error: [^\r\n]+/) || [e.message])[0]) })
      assert.match(unit.stdout, /# pass 1\b/)
      assert.match(unit.stdout, /# fail 0\b/)
    })

    async function deliverTaxCase(label, capture, { company = legalName, onlyTaxName = false } = {}) {
      const address = urlOf(label), host = new URL(address).hostname
      const rec = await create(east, address, { purchaseDate: '2024-01-15' })
      const site = await website(east, host), job = await mustClaim(String(site._id))
      const result = siteAnswer(job, { company })
      if (onlyTaxName) {
        const page = captured(address, number + ' 直営の店です。')
        result.sources[1] = page
        result.report.supplier.citations = [{ sourceId: page.id, quote: number }, { sourceId: capture.id, quote: company }]
      }
      if (capture) result.sources.push(capture)
      assert.equal((await post(job, result)).status, 200, label + ' delivered')
      return { address, rec, id: site._id }
    }
    async function expectLine(rec, expected, label) {
      let last
      try {
        return await until(label, async () => {
          const block = (await detail(east, rec)).website
          last = block.registryLine
          return last?.includes(expected) && block
        }, 6000)
      } catch { assert.fail(label + ': expected ' + expected + ', got ' + last) }
    }
    await check(24, async () => {
      const normal = await deliverTaxCase('registered', taxCapture())
      const inside = '国税庁公表サイト: 購入日（2024-01-15）に登録あり（登録日 2023-10-01・閲覧日 2024-01-31）'
      const first = await expectLine(normal.rec, inside, 'purchase day inside registration')
      assert.ok(first.text.endsWith(taxSource + '（閲覧日 2024-01-31）'), 'source attribution and capture day at the end of the block')
      assert.equal((await detail(east, normal.rec)).sellers[0].registryLine, first.registryLine, 'own-site seller reads its tax line')
      for (const [date, expected] of [
        ['2023-09-30', '購入日（2023-09-30）は登録日（2023-10-01）より前です（閲覧日 2024-01-31）'],
        ['2024-02-01', '閲覧日（2024-01-31）時点で登録あり（登録日 2023-10-01）。購入日はそれより後です'],
        ['', '閲覧日（2024-01-31）時点で登録あり（登録日 2023-10-01）']
      ]) {
        const rec = await create(east, normal.address, { purchaseDate: date })
        const block = await expectLine(rec, expected, 'per-order date ' + date)
        assert.equal((await list(east)).records.find(r => r.id === rec.id).website.registryLine, block.registryLine)
      }
      for (const [label, endLabel] of [['expiry', '失効'], ['cancel', '取消']]) {
        const end = [endLabel + '年月日', '令和6年1月20日']
        const { rec, address } = await deliverTaxCase(label, taxCapture(taxText({ end })))
        const future = await expectLine(rec, '購入日（2024-01-15）に登録あり', 'future end date')
        assert.ok(future.text.includes(endLabel + '日 2024-01-20'), 'future end date shown')
        for (const date of ['2024-01-20', '2024-01-21']) {
          await expectLine(await create(east, address, { purchaseDate: date }),
            '購入日（' + date + '）は' + endLabel + '日（2024-01-20）以後です', 'purchase on or after end')
        }
      }
      for (const [label, name, company, person, differs] of [
        ['different', '株式会社架空桜', legalName, false, true],
        ['personal', '架空　アオ', '架空 アオ', true, false],
        ['trade-name', '架空 アオ', '架空売店', true, true]
      ]) {
        const { rec } = await deliverTaxCase(label, taxCapture(taxText({ name, person })), { company })
        const block = await expectLine(rec, inside, label)
        assert.equal(block.text.includes('国税庁の登録名は「' + name + '」です（ページの記載と一致しません）'), differs, 'registered name comparison')
      }
      const taxNamed = await deliverTaxCase('tax-name', taxCapture(), { onlyTaxName: true })
      const named = await expectLine(taxNamed.rec, inside, 'tax office name only')
      assert.ok(named.text.includes('会社名は国税庁公表サイトの登録名です'))
      const absent = await deliverTaxCase('absent', taxCapture('検索対象の登録番号は存在しません。'))
      await expectLine(absent.rec, '国税庁公表サイトにこの番号はありません（閲覧日 2024-01-31）', 'absent number')
      const changed = await deliverTaxCase('changed', taxCapture(taxText().replace('最終更新年月日', '変更日')))
      await expectLine(changed.rec, '国税庁公表サイトのページを読み取れませんでした', 'unrecognised page')
      // A pre-upgrade row still has its original evidence slot, but no extracted copy.
      await rows.updateOne({ _id: normal.id }, { $unset: { taxPage: '', taxRequested: '' } })
      await expectLine(normal.rec, inside, 'pre-upgrade captured page')
      // Once extracted, the display must survive replacement of the two evidence slots.
      await evidence.deleteMany({ lookupId: normal.id })
      const legacy = rawOrder(east, 'legacy-date', 'registered.example.invalid', new Date())
      legacy.values.purchaseDate = '2024-02-31'
      await orders.insertOne(legacy)
      const retained = await expectLine({ id: String(legacy._id) },
        '閲覧日（2024-01-31）時点で登録あり（登録日 2023-10-01）', 'unreadable purchase date and retained copy')
      assert.ok(!retained.registryLine.includes('購入日はそれより後です'))
      const other = 'T1234567800002'
      for (const [label, page] of [
        ['wrong-url-number', taxCapture(taxText(), taxUrl(other))],
        ['wrong-host', taxCapture(taxText(), taxUrl(number).replace('www.invoice-kohyo.nta.go.jp', 'copy.example.invalid'))],
        ['wrong-page-number', taxCapture(taxText({ invoice: other }))],
        ['wrong-kind', { ...taxCapture(), kind: 'document' }]
      ]) {
        const { rec, id } = await deliverTaxCase(label, page)
        await until(label + ': unrelated capture accepted as the tax page', async () => (await rows.findOne({ _id: id })).state === 'queued')
        await expectLine(rec, '国税庁公表サイトを確認中', label)
        const job = await mustClaim(String(id))
        assert.equal(job.context.merchantUrl, taxUrl(number))
        assert.equal((await post(job, { sources: job.sources, report: blankReport() })).status, 200)
      }
    })
    await check(25, async () => {
      for (const returnsPage of [true, false]) {
        const { rec, id } = await deliverTaxCase('follow-' + returnsPage)
        const originalDetail = async () => (await ok('developer/sites?ownerId=' + east._id + '&lookupId=' + id, developer.token)).detail
        const beforeFollowUp = await originalDetail()
        await until('missing page never queued', async () => (await rows.findOne({ _id: id })).state === 'queued')
        const job = await mustClaim(String(id))
        assert.equal(job.context.merchantUrl, taxUrl(number))
        assert.equal(job.context.merchant, '')
        assert.deepEqual(Object.entries(job.context.source).filter(([, v]) => v).map(([k]) => k).sort(), ['kind', 'merchantUrl', 'purchaseDate'])
        assert.ok(!JSON.stringify(job).includes('follow-') && !JSON.stringify(job).includes(legalName))
        for (const word of ['ページリーダー', '検索', '会社', 'findings']) assert.ok(job.instruction.includes(word), word)
        const sources = returnsPage ? [...job.sources, taxCapture()] : job.sources
        assert.equal((await post(job, { sources, report: blankReport() })).status, 200)
        const block = await expectLine(rec, returnsPage ? '購入日（2024-01-15）に登録あり' : '国税庁公表サイトを読めませんでした', 'page-only result')
        const afterFollowUp = await originalDetail()
        assert.deepEqual(afterFollowUp.report, beforeFollowUp.report, 'tax follow-up replaced the original developer report')
        assert.deepEqual(afterFollowUp.sources, beforeFollowUp.sources, 'tax follow-up replaced the original captured pages')
        assert.deepEqual([block.company, block.number], [legalName, number])
        assert.equal((await rows.findOne({ _id: id })).kind, '自社販売')
        await pause(passMs * 2)
        assert.equal(await claim(), null, 'page-only job repeated after its result')
      }
      assert.ok(requests.every(r => /^\/jp\/auction\/[a-z0-9]+$/i.test(r.url)), 'only auction pages requested by the server')
      const accountRead = async () => (await ok('developer/sites?ownerId=' + east._id, developer.token)).accounts.find(a => a.id === String(east._id))
      const account = await accountRead()
      assert.deepEqual([account.numbersRead, account.readOnFollowUp, account.numbersWaiting, account.taxFailures],
        [1, 1, 0, { unread: 1 }], 'account tax-page counts')
      const repair = reason => ok('developer/sites/retry', developer.token, { ownerId: String(east._id), reason })
      assert.equal((await repair('tax_unrecognised')).queued, 0)
      assert.equal((await repair('tax_unread')).queued, 1, 'developer can retry just the missing page')
      const retry = await claim()
      assert.equal(retry.context.merchantUrl, taxUrl(number))
      assert.equal((await post(retry, { sources: [...retry.sources, taxCapture()], report: blankReport() })).status, 200)
      assert.equal((await accountRead()).numbersRead, 2)
      for (const ending of ['worker-failure', 'lost-lease']) {
        const { rec, id } = await deliverTaxCase(ending)
        await until('missing page queued after ' + ending, async () => (await rows.findOne({ _id: id })).state === 'queued')
        const job = await mustClaim(String(id))
        if (ending === 'worker-failure') {
          assert.equal((await post(job, { failed: true, diagnostic: { code: 'timed_out' } })).status, 200)
        } else {
          const expire = () => rows.updateOne({ _id: id }, { $set: { leaseUntil: new Date(0) } })
          await expire()
          assert.equal((await mustClaim(String(id))).context.merchantUrl, taxUrl(number))
          await expire()
          assert.equal(await claim(), null)
        }
        const block = await expectLine(rec, '国税庁公表サイトを読めませんでした', ending)
        assert.deepEqual([block.company, block.number], [legalName, number])
        await rows.updateOne({ _id: id }, { $set: { finishedAt: new Date(0) } })
        await pause(2 * passMs)
        assert.equal(await claim(), null, ending + ' was retried on another day')
      }
    })

    const correctionAction = 'correct_intake_party'
    async function customerConversation(user, record) {
      const agent = await pair(user, '33882')
      await ok('finance-chat/worker/heartbeat', agent.token, {})
      const workspace = 'finance-chat/workspace'
      const view = await ok(workspace, user.token)
      await ok(workspace, user.token, { requestId: crypto.randomUUID(), chatRevision: view.conversation?.revision || 0,
        text: 'この受付の購入サイトと販売者を指示どおり訂正してください。', context: { page: 'intake', recordId: record.id } })
      const { job } = await ok('finance-chat/worker/workspace-claim', agent.token, {})
      assert.ok(job.tools.some(t => t.name === correctionAction), 'Navi has no correction action')
      let nextSlot = 1
      const act = (name, args, slot = nextSlot++) => call('finance-chat/worker/workspace/' + job.id + '/actions',
        agent.token, { lease: job.lease, name, args, slot })
      const input = async (block, changes, index = 0) => {
        const read = await act('get_intake_record', {})
        assert.equal(read.status, 200)
        const party = block === 'website' ? read.data.result.website : read.data.result.sellers[index]
        assert.ok(Number.isInteger(party.revision) && party.lookupKey, 'fresh correction target and revision')
        return { block, lookupKey: party.lookupKey, revision: party.revision, ...changes }
      }
      const write = async (block, changes, index) => {
        const result = await act(correctionAction, await input(block, changes, index))
        assert.equal(result.status, 200, 'correction ' + changes.change + ' HTTP ' + result.status)
        assert.equal(result.data.receipt.state, 'done', 'durable correction receipt')
        assert.equal(result.data.receipt.nativeResourceIds.recordId, record.id)
        return result.data.receipt
      }
      return { job, act, input, write }
    }
    await check(26, async () => {
      const host = 'corrections.example.invalid', address = 'https://' + host + '/items/0'
      const rec = await create(east, address, { purchaseDate: '2024-01-15' })
      const navi = await customerConversation(east, rec)
      await finishWebsite(east, host, { kind: '出店者が販売', invoice: '' })
      const seller = await awaitSeller(east, address)
      const running = await mustClaim(String(seller._id))
      const foreign = await create(west, address)
      await finishWebsite(west, host, { kind: '出店者が販売', invoice: '' })
      const otherSeller = await awaitSeller(west, address)
      const otherJob = await mustClaim(String(otherSeller._id))
      assert.equal((await post(otherJob, siteAnswer(otherJob, { kind: '事業者', invoice: '' }))).status, 200)
      const foreignBefore = await detail(west, foreign)
      const company = '架空訂正会社', siteCompany = '架空訂正サイト', later = '架空再調査会社'
      const changed = await navi.write('seller', { change: 'company', company, number })
      assert.deepEqual(await detail(west, foreign), foreignBefore, 'correction reached the other account')
      const developerRead = await ok('developer/sites?ownerId=' + east._id + '&lookupId=' + seller._id, developer.token)
      const recorded = developerRead.detail.correction
      assert.equal(recorded.by, String(east._id))
      assert.equal(recorded.operationId, changed.operationId)
      assert.match(recorded.day, /^\d{4}-\d\d-\d\d$/)
      assert.match(recorded.before.text, /調査中/)
      assert.equal((await post(running, siteAnswer(running, { kind: '事業者', company: later, invoice: '' }))).status, 200)
      assert.equal((await detail(east, rec)).sellers[0].company, company, 'later lookup replaced seller correction')
      await until('customer number did not queue a page-only lookup', async () => (await row(String(seller._id))).taxJobNumber === number)
      const tax = await mustClaim(String(seller._id))
      assert.equal(tax.context.merchantUrl, taxUrl(number))
      assert.ok(!JSON.stringify(tax).includes(company))
      assert.equal((await post(tax, { sources: [...tax.sources, taxCapture()], report: blankReport() })).status, 200)
      await navi.write('website', { change: 'company', company: siteCompany })
      await importShop(east, [host])
      const both = (await list(east)).records
      assert.equal(both.length, 2)
      for (const order of both) {
        assert.equal(order.website.company, siteCompany)
        assert.equal(order.sellers[0].company, company)
        assert.match(order.sellers[0].text, /お客様の訂正（\d{4}-\d{2}-\d{2}）/)
        assert.match(order.sellers[0].text, new RegExp('登録名は「' + legalName + '」'))
      }
      assert.deepEqual(await detail(west, foreign), foreignBefore, 'correction reached the other account')
      await navi.write('seller', { change: 'private' })
      assert.equal((await detail(east, rec)).sellers[0].status, '個人の出品（お客様の訂正）')
      await navi.write('seller', { change: 'undo' })
      assert.equal((await detail(east, rec)).sellers[0].company, later)
      await navi.write('website', { change: 'undo' })
      await navi.write('website', { change: 'reread' })
      const reread = await mustClaim(String((await lookup(east, host))._id))
      assert.equal((await detail(east, rec)).website.company, legalName, 'keeps previous result while rereading')
      assert.equal((await post(reread, siteAnswer(reread, { kind: '出店者が販売', company: later, invoice: '' }))).status, 200)
      assert.equal((await detail(east, rec)).website.company, later)
      const failedSeller = String(seller._id)
      await navi.write('seller', { change: 'reread' })
      await post(await mustClaim(failedSeller), { failed: true, diagnostic: { code: 'interpreter_failed' } })
      for (const ending of ['delivered', 'lost-lease', 'withdrawn']) {
        await navi.write('seller', { change: 'company', company, number })
        await until('failed seller scheduled customer number', async () => (await row(failedSeller)).taxJobNumber === number)
        const pageJob = await mustClaim(failedSeller)
        if (ending === 'delivered') {
          assert.equal((await post(pageJob, { sources: [...pageJob.sources, taxCapture()], report: blankReport() })).status, 200)
        } else if (ending === 'lost-lease') {
          const expire = () => rows.updateOne({ _id: seller._id }, { $set: { leaseUntil: new Date(0) } })
          await expire()
          await mustClaim(failedSeller)
          await expire()
          assert.equal(await claim(), null)
        }
        await navi.write('seller', { change: 'undo' })
        const restored = await row(failedSeller)
        assert.deepEqual([restored.state, restored.failure], ['failed', 'interpreter_failed'],
          'restore ordinary failure after customer tax job: ' + ending)
      }
      await rows.updateOne({ _id: seller._id }, { $set: { finishedAt: new Date(0) } })
      await until('withdrawn correction permits next-day worker retry', async () => (await row(failedSeller)).state === 'queued')
      const retriedSeller = await mustClaim(failedSeller)
      assert.equal(retriedSeller.context.merchantUrl, address)
      assert.equal((await post(retriedSeller, siteAnswer(retriedSeller, { kind: '事業者', invoice: '' }))).status, 200)
      const outageId = await queue('customer-page-retry', 'website', new Date(), west)
      const outage = { failed: true, diagnostic: { code: 'interpreter_failed' } }
      assert.equal((await post(await mustClaim(outageId), outage)).status, 200)
      // Only move the retry date. Its first failure still follows every earlier delivery.
      await rows.updateOne({ _id: new mongoose.Types.ObjectId(outageId) }, { $set: { finishedAt: new Date(0) } })
      await until('other lookup did not retry', async () => (await row(outageId)).state === 'queued')
      const retry = await mustClaim(outageId)
      const pendingHost = 'queued-correction.example.invalid'
      const pendingOrder = await create(east, 'https://' + pendingHost + '/one')
      const pendingSite = await website(east, pendingHost)
      const pendingParty = (await detail(east, pendingOrder)).website
      const applied = await navi.act(correctionAction, { recordId: pendingOrder.id, block: 'website',
        lookupKey: pendingParty.lookupKey, revision: pendingParty.revision, change: 'company', company, number })
      assert.equal(applied.data.receipt?.state, 'done')
      await until('queued website did not schedule the customer number on the next pass',
        async () => (await lookup(east, pendingHost)).taxJobNumber === number)
      const follow = await mustClaim(String(pendingSite._id))
      assert.equal(follow.context.merchantUrl, taxUrl(number))
      assert.equal((await post(follow, { report: blankReport(), sources: [...follow.sources, taxCapture()] })).status, 200)
      assert.equal((await post(retry, outage)).status, 200)
      assert.equal((await row(outageId)).retryStopped, true, 'customer tax page delivery stops another repeated worker failure')
      const original = await mustClaim(String(pendingSite._id))
      assert.equal(original.context.merchantUrl, 'https://' + pendingHost + '/', 'original website lookup remains queued')
      assert.equal((await post(original, siteAnswer(original, { invoice: number }))).status, 200)
      await pause(2 * passMs)
      assert.equal(await claim(), null, 'later ordinary delivery repeated the customer tax lookup')
      assert.equal((await detail(east, pendingOrder)).website.company, company)
      const implicit = await create(east, urlOf('reread-seller'))
      await finishWebsite(east, 'reread-seller.example.invalid', { kind: '個人が出品', invoice: '' })
      const rereadSeller = async change => {
        const before = (await detail(east, implicit)).sellers[0]
        const answer = await navi.act(correctionAction, { recordId: implicit.id, block: 'seller',
          lookupKey: before.lookupKey, revision: before.revision, change })
        assert.equal(answer.data.receipt?.state, 'done')
      }
      await rereadSeller('reread')
      assert.match((await detail(east, implicit)).sellers[0].status, /個人の出品/)
      const perItem = await sellerRow(east, urlOf('reread-seller'))
      const itemJob = await mustClaim(String(perItem._id))
      assert.equal((await post(itemJob, siteAnswer(itemJob, { kind: '事業者', company: later, invoice: '' }))).status, 200)
      assert.equal((await detail(east, implicit)).sellers[0].company, later, 'explicit seller reread must show its delivered result')
      await rereadSeller('undo')
      assert.match((await detail(east, implicit)).sellers[0].status, /個人の出品/)
      const auctionOrders = []
      for (const id of ['FirstCorrectedStore', 'SecondCorrectedStore']) {
        auctionOrders.push(await create(east, auctionUrl(id), { merchant: 'InventedStoreId' }, auctionExtra('STORE')))
      }
      await awaitSeller(east, 'seller-id:InventedStoreId')
      const auctionParty = (await detail(east, auctionOrders[0])).sellers[0]
      const setPrivate = await navi.act(correctionAction, { recordId: auctionOrders[0].id, block: 'seller',
        lookupKey: auctionParty.lookupKey, revision: auctionParty.revision, change: 'private' })
      assert.equal(setPrivate.data.receipt?.state, 'done')
      assert.equal((await detail(east, auctionOrders[1])).sellers[0].status, '個人の出品（お客様の訂正）',
        'correction shared across different auctions of the same Seller ID')
    })
    await check(27, async () => {
      const host = 'sorting.example.invalid', links = ['a', 'b'].map(id => 'https://' + host + '/' + id)
      await importSheet(east, links)
      const [rec] = (await list(east)).records
      const navi = await customerConversation(east, rec)
      const waitingSite = await website(east, host)
      for (const ordinaryState of ['working', 'queued']) {
        if (ordinaryState === 'working') await mustClaim(String(waitingSite._id))
        await navi.write('website', { change: 'company', company: legalName, number })
        await navi.write('website', { change: 'reread' })
        const pageJob = await mustClaim(String(waitingSite._id))
        assert.equal(pageJob.context.merchantUrl, taxUrl(number))
        assert.equal((await post(pageJob, { sources: [...pageJob.sources, taxCapture()], report: blankReport() })).status, 200)
        await navi.write('website', { change: 'undo' })
        assert.equal((await row(String(waitingSite._id))).state, 'queued',
          'rereading a customer number must resume the ' + ordinaryState + ' ordinary lookup')
      }
      await finishWebsite(east, host, { kind: '自社販売', invoice: '' })
      await orders.updateOne({ _id: new mongoose.Types.ObjectId(rec.id) }, { $set: { updatedAt: new Date(0) } })
      const count = () => rows.countDocuments({ ownerId: east._id, type: 'seller' })
      assert.equal(await count(), 0)
      await navi.write('seller', { change: 'business' }, 1)
      const forced = await awaitSeller(east, links[1])
      assert.equal((await detail(east, rec)).sellers[1].status, '調査中')
      const job = await mustClaim(String(forced._id))
      const company = '架空の販売会社'
      assert.equal((await post(job, siteAnswer(job, { company, kind: '事業者', invoice: '' }))).status, 200)
      assert.deepEqual((await detail(east, rec)).sellers.map(s => s.company), [legalName, company])
      await navi.write('seller', { change: 'undo' }, 1)
      await navi.write('website', { change: 'kind', kind: '出店者が販売' })
      await awaitSeller(east, links[0])
      assert.equal(await count(), 2, 'old multi-link order sorted on next pass')
      assert.equal((await detail(east, rec)).sellers[1].company, company)
      await navi.write('website', { change: 'kind', kind: '個人が出品' })
      assert.ok((await detail(east, rec)).sellers.every(s => s.status.includes('個人の出品')))
      await navi.write('website', { change: 'kind', kind: '自社販売' })
      assert.ok((await detail(east, rec)).sellers.every(s => s.company === legalName))
      await navi.write('website', { change: 'kind', kind: '出店者が販売' })
      assert.equal((await detail(east, rec)).sellers[1].company, company)
      assert.equal((await row(String(forced._id))).state, 'ready', 'existing seller was researched twice')
      await navi.write('website', { change: 'undo' })
      assert.ok((await detail(east, rec)).sellers.every(s => s.company === legalName))
      // A private correction can create a seller row on an own-goods site before
      // it has ever needed a lookup. Removing it must leave future sorting usable.
      const thirdAddress = 'https://' + host + '/c'
      const third = await create(east, thirdAddress)
      const editedThird = await ok(recordPath(third.id), east.token, { revision: third.revision, values: { notes: 'Edited order' } }, 'PATCH')
      const editThird = async change => {
        const party = (await detail(east, third)).sellers[0]
        const result = await navi.act(correctionAction, { recordId: third.id, block: 'seller',
          lookupKey: party.lookupKey, revision: party.revision, change })
        assert.equal(result.data.receipt?.state, 'done')
      }
      await editThird('private')
      assert.equal(+(await sellerRow(east, thirdAddress)).newestOrderAt, +new Date(editedThird.updatedAt),
        'seller first created by correction must rank by the order’s last write')
      await editThird('undo')
      assert.equal((await detail(east, third)).sellers[0].company, legalName)
      await orders.updateOne({ _id: new mongoose.Types.ObjectId(third.id) }, { $set: { updatedAt: new Date(0) } })
      await navi.write('website', { change: 'kind', kind: '出店者が販売' })
      await until('new sorting left a never-researched seller without a lookup',
        async () => (await sellerRow(east, thirdAddress))?.state === 'queued')
    })
    await check(28, async () => {
      const host = 'receipt.example.invalid', rec = await create(east, urlOf('receipt'))
      const navi = await customerConversation(east, rec)
      assert.equal(navi.job.tools.filter(t => t.name.includes('intake')).length, 15)
      await finishWebsite(east, host, { invoice: '' })
      const foreign = await create(west, urlOf('receipt'))
      const args = await navi.input('website', { change: 'company', company: '架空の控え会社' })
      const perform = () => navi.act(correctionAction, args, 95)
      const first = await perform()
      assert.equal(first.status, 200)
      const receipt = first.data.receipt
      assert.deepEqual(receipt.requestedFields, ['company'], 'receipt names the requested correction field once')
      assert.equal(receipt.acceptedRevision, args.revision + 1)
      const after = await lookup(east, host)
      assert.deepEqual((await perform()).data.receipt, receipt)
      assert.deepEqual(await lookup(east, host), after, 'action done twice for one marker')
      assert.equal((await navi.act(correctionAction, args)).status, 409, 'new instruction with stale revision')
      await navi.write('website', { change: 'undo' })
      await col('financeactionoperations').updateOne({ operationId: receipt.operationId }, { $set: {
        state: 'claimed', lease: 'lost-acknowledgement', leaseUntil: new Date(0) }, $unset: { receipt: '', completedAt: '' } })
      const beforeRecovery = await lookup(east, host)
      const recovered = (await perform()).data.receipt
      assert.equal(recovered.state, 'done', 'recover earlier marker after undo')
      assert.deepEqual(recovered.nativeResourceIds, receipt.nativeResourceIds)
      assert.equal(recovered.acceptedRevision, receipt.acceptedRevision)
      assert.deepEqual(await lookup(east, host), beforeRecovery, 'recovery repeated a correction')
      assert.equal((await navi.act(correctionAction, { ...args, recordId: foreign.id })).status, 404)
      await accounts.deleteOne(membership(east))
      const refused = await navi.act(correctionAction, { ...args, revision: beforeRecovery.revision })
      assert.equal(refused.status, 403, 'unlisted account cannot correct')
      assert.deepEqual(await lookup(east, host), beforeRecovery)
      await ok('finance-chat/worker/heartbeat', worker.token, {})
      const offline = await call('finance-chat/workspace', west.token, { requestId: crypto.randomUUID(), chatRevision: 0,
        text: 'この会社を訂正してください。', context: { page: 'intake', recordId: foreign.id } })
      assert.equal(offline.status, 409)
      assert.match(JSON.stringify(offline.data), /AIに接続できません/)
      assert.equal((await ok('finance-chat/worker/workspace-claim', worker.token, {})).job, null)
    })

    if (!process.env.OMF_LOOKUPS_MUTANT) await check('real-worker', async () => {
      for (const key of ['OMF_TEST_RESEARCH_CLI', 'OMF_TEST_CLAUDE_CONFIG_DIR', 'OMF_TEST_RESEARCH_PAGE']) {
        if (!process.env[key]) throw Error('NOT RUN, ' + key + ' is unset')
      }
      const url = new URL(process.env.OMF_TEST_RESEARCH_PAGE)
      assert.equal(url.protocol, 'https:')
      const id = await service.queueIntakeLookup({ ownerId: String(east._id), type: 'website', host: url.hostname,
        identity: '', merchantUrl: url.origin + '/', merchant: '', newestOrderAt: new Date() })
      const config = { enabled: true, baseUrl: origin, token: worker.token, inferenceDirectory: directory,
        cliPath: process.env.OMF_TEST_RESEARCH_CLI, claudeConfigDirectory: process.env.OMF_TEST_CLAUDE_CONFIG_DIR }
      const { Vault } = await import('../collector/vault.mjs')
      await new Vault(directory).update(() => config)
      const { ResearchWorker } = await import('../research-worker/worker.mjs')
      assert.ok(await new ResearchWorker(config, directory).cycle())
      const r = await row(String(id))
      assert.equal(r.state, 'ready')
      const finding = r.report.findings.find(f => f.field === 'companyInfo')
      assert.ok(['自社販売', '出店者が販売', '個人が出品', '出店者と個人'].includes(finding?.value))
      const saved = await evidence.findOne({ lookupId: new mongoose.Types.ObjectId(id) })
      const pages = saved.sources.filter(s => s.kind === 'web')
      assert.ok(finding.citations.some(c => pages.some(p => p.id === c.sourceId && new URL(p.url).hostname === url.hostname && p.text.includes(c.quote))))
      console.log('Captured hosts outside website:', [...new Set(pages.map(p => new URL(p.url).hostname).filter(h => h !== url.hostname))].join(', '))
    })
    if (failed.length) process.exitCode = 1
  } finally {
    if (server && server.exitCode === null) { server.kill(); await closed }
    if (auctionServer) { auctionServer.closeAllConnections(); await new Promise(resolve => auctionServer.close(resolve)) }
    await mongoose.disconnect()
    if (mongo) await mongo.stop()
    await fsp.rm(directory, { recursive: true, force: true, maxRetries: 5 })
  }
}
main().catch(error => { console.error('SETUP/teardown:', error.message); process.exitCode = 1 })

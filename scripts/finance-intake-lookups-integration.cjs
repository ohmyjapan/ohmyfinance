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

async function main() {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'omf-lookup-'))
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
    const call = async (route, token, body) => {
      const r = await fetch(origin + '/api/' + route, { method: body === undefined ? 'GET' : 'POST',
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
      try {
        await rows.deleteMany({})
        await evidence.deleteMany({})
        await accounts.deleteMany({})
        await accounts.insertMany([operator, ...memberships].map(doc => ({ ...doc })))
        await fn()
        console.log('PASS lookups:' + number)
      } catch (error) {
        failed.push(number)
        console.log('FAIL lookups:' + number + ' ' + error.message.split('\n')[0])
      }
    }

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
    if (!process.env.OMF_LOOKUPS_MUTANT) await check('real-worker', async () => {
      for (const key of ['OMF_TEST_RESEARCH_CLI', 'OMF_TEST_CLAUDE_CONFIG_DIR', 'OMF_TEST_RESEARCH_PAGE']) {
        if (!process.env[key]) throw Error('NOT RUN, ' + key + ' is unset')
      }
      const url = new URL(process.env.OMF_TEST_RESEARCH_PAGE)
      assert.equal(url.protocol, 'https:')
      const id = await service.queueIntakeLookup({ ownerId: String(listed._id), type: 'website', host: url.hostname,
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
    await mongoose.disconnect()
    if (mongo) await mongo.stop()
    await fsp.rm(directory, { recursive: true, force: true, maxRetries: 5 })
  }
}
main().catch(error => { console.error('SETUP/teardown:', error.message); process.exitCode = 1 })

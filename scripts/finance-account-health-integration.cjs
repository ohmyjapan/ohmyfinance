const assert = require('node:assert/strict')
const { ObjectId } = require('mongodb')

// Run via OMF_TEST_ACCOUNT_HEALTH_ONLY=1 node scripts/finance-integration.cjs.
// The parent owns the loopback server, two synthetic users and disposable database.
module.exports = async function accountHealthTest({ db, call, token, other, origin, uri, pass }) {
  const path = '/api/finance/account-health'
  const get = async (who = token) => {
    const reply = await call(path, { token:who })
    assert.equal(reply.status,200)
    return reply.data.accounts
  }
  const write = async (route, body, who = token, method = 'POST') => {
    const reply = await call(route, { token:who, method, body })
    assert.equal(reply.status,200,JSON.stringify({route, status:reply.status, error:reply.data?.statusMessage}))
    return reply.data
  }
  const card = '/api/finance/accounts'
  const collect = '/api/finance/collector'
  assert.equal((await call(path)).status,401)
  assert.deepEqual(await get(),[])
  const account = (await write(card,{name:'業務カード',primaryCard:'12345',cardIdentifiers:['12345'],
    otpRecipient:'finance@example.invalid',otpMailbox:'finance@example.invalid'})).account
  const bankPath = '/api/finance-payments/bank/accounts'
  const bank = (await write(bankPath,{name:'営業口座'})).account
  await write(bankPath,{name:'別のお客様の口座'},other)
  assert.equal((await get()).length,2)
  assert.deepEqual((await get(other)).map(a=>a.name),['別のお客様の口座'])
  const forged = await call(path+'?ownerId='+account.ownerId,{token:other})
  assert.deepEqual(forged.data.accounts.map(a=>a.name),['別のお客様の口座'])
  assert.ok((await get()).every(a=>a.signal==='off'))
  const enabled = {enabled:true,hour:9}
  await write(card+'/'+account._id+'/auto-sync',enabled,token,'PUT')
  assert.equal((await get()).find(a=>a.kind==='card').signal,'waiting')
  const device = (await write('/api/finance/collectors',{name:'Fixture PC',accountIds:[account._id]})).token
  const claim = () => write(collect+'/claim',{capabilities:['amex-recent-v1']},device)
  const closed = async state => {
    await write(card+'/'+account._id+'/sync',{})
    const job = (await claim()).account
    const body = {accountId:account._id,jobId:job.jobId,state}
    await write(collect+'/status',{...body,state:'verification_required'},device)
    await write(collect+'/status',body,device)
    await call(collect+'/status',{token:device,method:'POST',body})
    return (await get()).find(a=>a.kind==='card').lanes[0]
  }
  assert.equal((await closed('complete')).signal,'green')
  for (let i=1;i<=6;i++) {
    const lane = await closed('failed')
    assert.deepEqual([lane.failures,lane.signal],[i,i<=5?'yellow':'red'])
  }
  // Re-saving the existing schedule keeps the incident and the original observation epoch.
  await write(card+'/'+account._id+'/auto-sync',{enabled:true,hour:10},token,'PUT')
  for (let i=1;i<=5;i++) {
    const lane = await closed('complete')
    assert.deepEqual([lane.recovery,lane.signal],i===5?[0,'green']:[i,'red'])
  }
  assert.equal((await get()).find(a=>a.kind==='card').lanes[0].recent.length,6)
  const beforeRecent = (await get()).find(a=>a.id===account._id)
  await write(card+'/'+account._id+'/sync',{source:'recent'})
  const recent = (await claim()).account
  await write(collect+'/status',{accountId:account._id,jobId:recent.jobId,state:'failed'},device)
  assert.deepEqual((await get()).find(a=>a.id===account._id),beforeRecent)
  pass('real card registration, collector terminal reports, duplicate replies, recovery, scheduling and client isolation')

  // Start with the retained format from before the dashboard. Queue the next daily job through
  // the scheduler to prove that retiring the old slot preserves the failure during its successor.
  const aplus = (await write(card,{name:'経費カード',provider:'aplus',primaryCard:'6789',cardIdentifiers:['6789']})).account
  await write('/api/finance/collectors',{name:'Fixture Aplus PC',accountIds:[aplus._id]})
  const failedAt = new Date()
  await db.collection('financialaccounts').updateOne({_id:new ObjectId(aplus._id)},{$set:{
    autoSync:enabled, jobId:'legacy-aplus',jobState:'failed',jobLeaseUntil:new Date(+failedAt+180000),
    aplusRunHistory:[{jobId:'legacy-aplus',state:'failed',at:failedAt}],
  }})
  const beforeQueue = (await get()).find(a=>a.id===aplus._id)
  assert.equal(beforeQueue.lanes[0].failures,1)
  require('tsx/cjs')
  const mongoose = require('mongoose')
  assert.equal(new URL(uri).hostname,'127.0.0.1')
  process.env.MONGO_URI = uri
  process.env.JWT_SECRET = require('node:crypto').randomBytes(32).toString('hex')
  try {
    const {runSyncSchedule} = require('../server/services/financeSyncScheduler.ts')
    const calendar = new Date(Date.now()+86400000)
    calendar.setUTCHours(10)
    const [one,two] = await Promise.all([runSyncSchedule(calendar),runSyncSchedule(calendar)])
    assert.equal([...one.queued,...two.queued].filter(id=>id===aplus._id).length,1)
    assert.deepEqual((await get()).find(a=>a.id===aplus._id),beforeQueue)
  } finally {
    require('../server/services/tokenBlacklistService.ts').stopCleanup()
    await mongoose.disconnect()
    delete process.env.MONGO_URI
    delete process.env.JWT_SECRET
  }
  pass('a failed optional Amex recent check stays separate; two competing daily ticks preserve one Aplus failure and queue one successor')

  const banks = db.collection('financebankaccounts'), jobs = db.collection('financebankjobs')
  const bankId = new ObjectId(bank.id), ownerId = new ObjectId(account.ownerId)
  const serverNow = Date.now(), start = serverNow - 6*3600000
  const setting = {enabled:true,savedAt:new Date(start)}
  await banks.updateOne({_id:bankId},{$set:{schedule:setting,balanceSetting:setting}})
  const job = (kind, state, step) => ({ownerId,bankAccountId:bankId,jobId:kind+'-'+step,open:false,kind,state,
    requestedAt:new Date(start+step*60000),completedAt:new Date(start+step*60000)})
  await jobs.insertMany([job('retrieve','failed',1),job('observe','complete',2),job('retrieve','superseded',3),
    ...Array.from({length:9},(_,i)=>job('balance','complete',i+1))])
  const bankRow = async () => (await get()).find(a=>a.kind==='bank')
  let b = await bankRow()
  assert.deepEqual([b.signal,...b.lanes.map(l=>l.signal)],['yellow','yellow','green'])
  assert.equal(b.lanes[0].recent.length,1)
  assert.equal(b.lanes[1].recent.length,6)
  await jobs.insertMany(Array.from({length:5},(_,i)=>job('retrieve','failed',i+4)))
  b = await bankRow()
  assert.equal(b.signal,'red')
  assert.equal(b.lanes[0].failures,6)
  const old = new Date(serverNow-49*3600000)
  await banks.insertOne({ownerId,name:'新規口座',createdAt:old,schedule:{enabled:true,savedAt:old}})
  assert.equal((await get()).find(a=>a.name==='新規口座').lanes[0].stale,true)
  const reserve = await banks.insertOne({ownerId,name:'仕入口座',createdAt:new Date(start),schedule:setting})
  await jobs.insertOne({...job('retrieve','failed',20),bankAccountId:reserve.insertedId})
  assert.equal((await call(path,{token:device})).status,401)
  const json = JSON.stringify(await get())
  for (const field of ['otpMailbox','primaryCard','jobId','ownerId','collectorId','snapshot']) assert.ok(!json.includes('"'+field+'"'))
  pass('bank lanes remain independent, ignored jobs never count, idle 48-hour escalation works without a checker visit')

  // Optional headless UX verification against this same authenticated build.
  if (process.env.OMF_HEALTH_TEST_CHROME) {
    const browser = await require('puppeteer-core').launch({executablePath:process.env.OMF_HEALTH_TEST_CHROME,headless:true,
      args:['--disable-background-networking','--no-first-run']})
    try {
      const page = await browser.newPage()
      await page.evaluateOnNewDocument(access => {localStorage.setItem('auth_token',access);localStorage.setItem('theme','light')},token)
      await page.setViewport({width:1280,height:900})
      await page.goto(origin+'/',{waitUntil:'domcontentloaded'})
      const panel = 'section[aria-labelledby="collection-health-title"]'
      await page.waitForSelector(panel+' summary [data-signal="red"]',{timeout:45000})
      assert.equal(await page.$$(panel+' details[open]').then(rows=>rows.length),0)
      const degraded = await page.$$eval(panel+' .account > summary', rows => {
        const account = rows.find(row => row.textContent.includes('営業口座'))
        return [account?.querySelector('.statement')?.textContent,account?.querySelector('.balance')?.textContent]
      })
      assert.match(degraded[0],/6/)
      assert.match(degraded[1],/正常/)
      const first = await page.$(panel+' details:has(.history) > summary')
      await first.focus()
      await page.keyboard.press('Enter')
      await page.waitForSelector(panel+' details[open] .history',{visible:true})
      for (const [label,width] of [['desktop',1280],['mobile',390]]) {
        await page.setViewport({width,height:900})
        assert.equal(await page.$eval(panel,node=>node.scrollWidth>node.clientWidth+1),false)
        if (label === 'mobile') { await first.focus(); await page.keyboard.press('Enter') }
        if (process.env.OMF_HEALTH_TEST_OUTPUT) await (await page.$(panel)).screenshot({path:require('path').join(process.env.OMF_HEALTH_TEST_OUTPUT,label+'.png')})
      }
      let unavailable = true
      await page.setRequestInterception(true)
      page.on('request',r=>r.url().includes(path)
        ? r.respond(unavailable ? {status:503,body:'unavailable'} : {status:200,contentType:'application/json',body:JSON.stringify({accounts:[],checkedAt:Date.now()})})
        : r.continue())
      const button = await page.$(panel+' button')
      await button.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}))
      await page.click(panel+' button')
      await page.waitForSelector(panel+' [role="alert"]')
      assert.ok(await page.$(panel+' summary'))
      unavailable = false
      await page.click(panel+' button')
      await page.waitForFunction(selector => document.querySelector(selector)?.textContent.includes('登録された銀行口座・カードはまだありません。'),{},panel)
      assert.equal(await page.$(panel+' summary'),null)
      pass('authenticated home renders on desktop and mobile, keyboard details work, failed refresh preserves the dated report')
    } finally { await browser.close() }
  }
}

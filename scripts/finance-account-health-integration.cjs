const assert = require('node:assert/strict')
const { ObjectId } = require('mongodb')

// Run via OMF_TEST_ACCOUNT_HEALTH_ONLY=1 node scripts/finance-integration.cjs.
// The parent owns the loopback server, two synthetic users and disposable database.
module.exports = async function accountHealthTest({ db, call, token, other, primary, secondary, origin, uri, pass }) {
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

  // First dashboard visit after an upgrade. Older accounts have no saved health or enable time.
  const cards = db.collection('financialaccounts'), hour = 3600000, now = Date.now()
  const amexLegacy = (await write(card,{name:'旧形式 Amex',primaryCard:'91234',cardIdentifiers:['91234'],
    otpRecipient:'finance@example.invalid',otpMailbox:'finance@example.invalid'})).account
  const aplusLegacy = (await write(card,{name:'旧形式 Aplus',provider:'aplus',primaryCard:'4321',cardIdentifiers:['4321']})).account
  const oldCard = {autoSync:enabled,createdAt:new Date(now-500*hour)}
  const settledAt = now-2*hour
  await cards.updateOne({_id:new ObjectId(amexLegacy._id)},{$set:{...oldCard,jobId:'closed-amex',jobState:'complete',
    jobLeaseUntil:new Date(settledAt+180000)}})
  // Four daily successes follow a 72-hour gap. A repeated report for one job counts once.
  const history = [150,78,54,30,6].map(hours=>({jobId:'closed-'+hours,state:'complete',at:new Date(now-hours*hour)})).reverse()
  const aplusFilter = {_id:new ObjectId(aplusLegacy._id)}
  await cards.updateOne(aplusFilter,{$set:{...oldCard,jobId:history[0].jobId,jobState:'complete',
    jobLeaseUntil:new Date(+history[0].at+180000),aplusRunHistory:[history[0],...history]}})
  const firstVisit = await get()
  const amexLane = firstVisit.find(a=>a.id===amexLegacy._id).lanes[0]
  assert.deepEqual([amexLane.signal,amexLane.lastSuccess,amexLane.recent],['green',settledAt,[{at:settledAt,state:'complete'}]])
  const aplusLane = firstVisit.find(a=>a.id===aplusLegacy._id).lanes[0]
  assert.deepEqual([aplusLane.signal,aplusLane.stale,aplusLane.recovery,aplusLane.lastSuccess],['red',false,4,+history[0].at])
  assert.deepEqual(aplusLane.recent,history.map(event=>({at:+event.at,state:'complete'})))
  const fifth = {jobId:'closed-fifth',state:'complete',at:new Date(now)}
  await cards.updateOne(aplusFilter,{$push:{aplusRunHistory:{$each:[fifth],$position:0}},
    $set:{jobId:fifth.jobId,jobLeaseUntil:new Date(now+180000)}})
  const recovered = (await get()).find(a=>a.id===aplusLegacy._id).lanes[0]
  assert.deepEqual([recovered.signal,recovered.recovery,recovered.lastSuccess],['green',0,now])
  assert.equal(await cards.countDocuments({_id:{$in:[aplusFilter._id,new ObjectId(amexLegacy._id)]},statementHealth:{$exists:true}}),0)
  pass('first view of legacy Amex and Aplus uses dated evidence: latest closed Amex, 72-hour Aplus gap, duplicate reports and fifth-success recovery')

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
      await page.evaluateOnNewDocument(session => {
        localStorage.setItem('ohmyfinance_session',JSON.stringify(session))
        localStorage.setItem('theme','light')
      },{sessionId:'primary',tokens:primary.tokens,user:primary.user})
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
      // A real renewal in a second tab delivers the same storage event the OMF session store consumes.
      const sessionTab = await browser.newPage()
      await sessionTab.goto(origin+'/api/health')
      await page.bringToFront()
      await first.focus()
      await page.keyboard.press('Enter')
      await page.waitForSelector(panel+' details[open] .history',{visible:true})
      const openReport = () => page.$eval(panel,node=>[
        node.querySelector('details.account[open] summary')?.textContent,
        node.querySelector('footer > p')?.textContent,
      ])
      const beforeRenewal = await openReport()
      let reply = 'unavailable', held
      const nextRequest = () => new Promise((resolve,reject)=>{
        const timeout=setTimeout(()=>reject(new Error('Dashboard did not request the new report within 10 seconds')),10000)
        held=request=>{clearTimeout(timeout);resolve(request)}
      })
      await page.setRequestInterception(true)
      page.on('request',r=>{
        if (!r.url().endsWith(path)) return r.continue()
        if (held) { const resolve=held; held=undefined; resolve(r); return }
        if (reply==='unavailable') return r.respond({status:503,body:'unavailable'})
        if (reply==='empty') return r.respond({status:200,contentType:'application/json',body:JSON.stringify({accounts:[],checkedAt:Date.now()})})
        return r.continue()
      })
      const renewed = await sessionTab.evaluate(async () => {
        const session=JSON.parse(localStorage.getItem('ohmyfinance_session'))
        const r=await fetch('/api/auth/refresh',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({refreshToken:session.tokens.refreshToken})})
        if (!r.ok) return false
        const {tokens}=await r.json()
        if (tokens.accessToken===session.tokens.accessToken) return false
        localStorage.setItem('ohmyfinance_session',JSON.stringify({...session,tokens}))
        return true
      })
      assert.equal(renewed,true)
      await page.waitForSelector(panel+' [role="alert"]')
      assert.deepEqual(await openReport(),beforeRenewal)
      assert.equal(await page.$(panel+' [role="status"]'),null)
      reply='live'
      const button = await page.$(panel+' button')
      await button.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}))
      await page.click(panel+' button')
      await page.waitForSelector(panel+' [role="alert"]',{hidden:true})
      assert.equal((await openReport())[0],beforeRenewal[0])

      // Hold both HTTP requests across a real owner switch. The old response arrives last.
      const pendingOld = nextRequest()
      await page.click(panel+' button')
      const oldRequest = await pendingOld
      const pendingNew = nextRequest()
      await sessionTab.evaluate(session=>localStorage.setItem('ohmyfinance_session',JSON.stringify(session)),
        {sessionId:'secondary',tokens:secondary.tokens,user:secondary.user})
      const newRequest = await pendingNew
      await page.waitForSelector(panel+' [role="status"]')
      assert.equal(await page.$(panel+' details.account'),null)
      await newRequest.continue()
      const onlySecondary = selector => {
        const rows=document.querySelectorAll(selector+' details.account')
        return rows.length===1 && rows[0].textContent.includes('別のお客様の口座')
      }
      await page.waitForFunction(onlySecondary,{},panel)
      const oldResponse=page.waitForResponse(r=>r.request()===oldRequest)
      await oldRequest.continue()
      const late=await oldResponse
      assert.equal(late.status(),200)
      assert.ok((await late.json()).accounts.some(a=>a.name==='営業口座'))
      await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))))
      assert.equal(await page.evaluate(onlySecondary,panel),true)
      reply='empty'
      await page.click(panel+' button')
      await page.waitForFunction(selector => document.querySelector(selector)?.textContent.includes('登録された銀行口座・カードはまだありません。'),{},panel)
      assert.equal(await page.$(panel+' summary'),null)
      pass('desktop and mobile home: dated report and open row survive session renewal and request failure; an owner switch clears old rows and ignores the late reply')
    } finally { await browser.close() }
  }
}

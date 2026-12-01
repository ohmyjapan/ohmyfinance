const assert = require('node:assert/strict')
const { createHmac } = require('node:crypto')

// The build, database and signed events here belong to a disposable loopback fixture.
module.exports = async function({db,uri,call,token,other,primary,origin,plainOrigin,pass}) {
  assert.equal(new URL(origin).hostname,'127.0.0.1')
  assert.equal(new URL(uri).hostname,'127.0.0.1')
  const route='/api/finance-health-slack'
  assert.equal((await call(route)).status,401)
  await require('./finance-health-slack-setup.cjs').verifyBrowserOrigin(origin)
  assert.equal((await call(route,{token})).data.available,true)
  const wrongOrigin=await fetch(plainOrigin+route,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token,Origin:plainOrigin},body:JSON.stringify({action:'start'})})
  assert.equal((await wrongOrigin.json()).canonicalUrl,origin+'/#collection-slack-settings')
  assert.equal(wrongOrigin.headers.get('set-cookie'),null)
  assert.equal(await db.collection('healthslackconnects').countDocuments(),0)
  const bank=(await call('/api/finance-payments/bank/accounts',{token,method:'POST',body:{name:'テスト銀行'}})).data.account
  const browser=await require('puppeteer-core').launch({executablePath:process.env.OMF_HEALTH_TEST_CHROME,headless:true,acceptInsecureCerts:true,
    args:['--disable-background-networking','--no-first-run']})
  try {
    const page=await browser.newPage()
    await page.evaluateOnNewDocument(session=>localStorage.setItem('ohmyfinance_session',JSON.stringify(session)),
      {sessionId:'health-fixture',tokens:primary.tokens,user:primary.user})
    assert.match(bank.id,/^[0-9a-f]{24}$/)
    await page.goto(origin+'/#collection-bank-'+bank.id,{waitUntil:'domcontentloaded'})
    const section='section[aria-labelledby="collection-health-title"]'
    await page.waitForSelector('#collection-bank-'+bank.id+'[open]',{timeout:45000})
    const panel='#collection-slack-settings'
    const closeAssistant=async()=>{
      const close=await page.$('[data-assistant-close]')
      if(close && await close.isVisible()) await close.click()
    }
    await closeAssistant()
    await page.waitForSelector(panel+' > summary',{visible:true})
    await page.focus(panel+' > summary');await page.keyboard.press('Enter')
    const button=async label=>{
      const handle=await page.waitForFunction((s,text)=>[...document.querySelectorAll(s+' button')].find(b=>!b.disabled && b.innerText===text),{},panel,label)
      await closeAssistant()
      await handle.asElement().evaluate(el=>el.scrollIntoView({block:'center'}))
      await handle.asElement().click()
    }
    const fs=require('node:fs'),receipt=process.env.OMF_HEALTH_SLACK_SETUP_FILE
    const ready=fs.readFileSync(receipt,'utf8')
    fs.writeFileSync(receipt,'{}')
    await button('更新')
    await page.waitForFunction(s=>document.querySelector(s+' > summary')?.textContent.includes('準備中'),{},panel)
    assert.equal(await page.$eval(panel,n=>[...n.querySelectorAll('button')].some(b=>b.textContent==='Slackを接続')),false)
    assert.equal(await page.$(panel+' code'),null)
    const blocked=await call(route,{token,method:'POST',body:{action:'start'}})
    assert.equal(blocked.status,503)
    for(const width of [1280,390]) {
      await page.setViewport({width,height:900})
      if(process.env.OMF_HEALTH_TEST_OUTPUT)await (await page.$(section)).screenshot({path:require('node:path').join(process.env.OMF_HEALTH_TEST_OUTPUT,'slack-preparing-'+width+'.png')})
    }
    fs.writeFileSync(receipt,ready)
    await button('更新')
    await page.setRequestInterception(true)
    let authorization
    page.on('request',async req=>{
      if(req.url().startsWith('https://slack.com/oauth/v2/authorize')) {
        authorization=new URL(req.url())
        return req.respond({status:200,contentType:'text/html',body:'<p>Isolated Slack authorization fixture</p>'})
      }
      return req.continue()
    })
    await button('Slackを接続')
    for(let i=0;!authorization&&i<30;i++)await new Promise(r=>setTimeout(r,100))
    assert.ok(authorization,'The real Connect Slack button opens Slack authorization')
    assert.equal(authorization.searchParams.get('client_id'),'12345.67890')
    const callback=origin+route+'/oauth?state='+authorization.searchParams.get('state')+'&code=fixture-authorization'
    await page.goto(origin+route+'/oauth?state=invalid&code=invalid',{waitUntil:'domcontentloaded'})
    await page.waitForFunction(s=>document.querySelector(s)?.textContent.includes('Slackの接続が完了しませんでした'),{},panel)
    await page.goto(callback,{waitUntil:'domcontentloaded'})
    await closeAssistant()
    await page.waitForSelector(panel+' > summary',{visible:true})
    assert.equal(new URL(page.url()).searchParams.get('slack'),'confirm')
    await page.waitForFunction(s=>document.querySelector(s)?.open,{},panel)
    await button('更新')
    await page.waitForFunction(s=>document.querySelector(s+' a[href*="CFIXTURE"]')?.textContent==='#omf-fixture',{},panel)
    await button('このチャンネルで通知を受け取る')
    await page.waitForFunction(s=>document.querySelector(s)?.textContent.includes('Slack通知先'),{},panel)
    assert.equal((await call(route,{token:other})).data.enabled,false)
    const binding=await db.collection('healthsubscriptions').findOne({recipient:'UFIXTURE',enabled:true})
    const posts=await exerciseDelivery({uri,binding,bankId:bank.id,eventsUrl:origin+route+'/events'})
    assert.equal(posts.length,2)
    assert.equal(posts[1].thread_ts,posts[0].ts)
    const delivered=(await call(route,{token})).data.history
    assert.ok(delivered.some(n=>n.event==='red' && n.status==='sent' && n.ackAt))
    await button('更新')
    await page.waitForSelector(panel+' ul li')
    await page.click(panel+' details > summary')
    await page.waitForSelector(panel+' ul li',{visible:true})
    await page.waitForFunction(s=>[...document.querySelectorAll(s+' ul li')].some(n=>n.textContent.includes('要対応') && n.textContent.includes('配信済み') && n.textContent.includes('確認済み')),{},panel)
    const entries=await page.$$eval(panel+' ul li',items=>items.map(n=>n.textContent))
    assert.ok(entries.some(text=>text.includes('要対応') && text.includes('配信済み') && text.includes('確認済み')),entries.join('\n'))
    assert.deepEqual((await call(route,{token:other})).data.history,[])
    for (const width of [1280,390]) {
      await page.setViewport({width,height:900})
      await closeAssistant()
      assert.equal(await page.$eval(panel,n=>n.scrollWidth>n.clientWidth+1),false)
      for(const label of ['通知先を変更','通知を停止','更新']) {
        const control=await page.waitForFunction((s,text)=>[...document.querySelectorAll(s+' button')].find(b=>b.textContent===text),{},panel,label)
        await control.asElement().evaluate(el=>el.scrollIntoView({block:'center'}))
        assert.equal(await control.asElement().evaluate(el=>{
          const rect=el.getBoundingClientRect(),hit=document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2)
          return el===hit || el.contains(hit)
        }),true,'Visible control is reachable at '+width+': '+label)
      }
      if(process.env.OMF_HEALTH_TEST_OUTPUT) await (await page.$(section)).screenshot({path:require('node:path').join(process.env.OMF_HEALTH_TEST_OUTPUT,'slack-'+width+'.png')})
    }
    await button('通知を停止')
    await page.waitForFunction(s=>document.querySelector(s+' summary')?.textContent.includes('オフ'),{},panel)
    assert.equal((await call(route,{token})).data.enabled,false)
    await page.goto(origin+route+'/oauth?error=app_not_distributed',{waitUntil:'domcontentloaded'})
    await page.waitForFunction(s=>document.querySelector(s)?.textContent.includes('Slackが接続を許可しませんでした'),{},panel)
    await button('Slackを接続')
    await page.waitForFunction(()=>location.hostname==='slack.com')
    await page.goto(origin+route+'/oauth?state='+authorization.searchParams.get('state')+'&code=fixture-dm',{waitUntil:'domcontentloaded'})
    await page.waitForFunction(s=>document.querySelector(s)?.textContent.includes('通知先には、ワークスペースを選び'),{},panel)
    await button('Slackを接続')
    await page.waitForFunction(()=>location.hostname==='slack.com')
    await page.goto(origin+route+'/oauth?state='+authorization.searchParams.get('state')+'&code=bad-operator-credentials',{waitUntil:'domcontentloaded'})
    await page.waitForFunction(s=>document.querySelector(s)?.textContent.includes('OMF側の対応をお待ちください'),{},panel)
    assert.equal((await call(route,{token})).data.ready,false)
    assert.equal(await page.$eval(panel,n=>[...n.querySelectorAll('button')].some(b=>b.textContent==='Slackを接続')),false)
    pass('HTTPS canonical origin, preparing state, browser Slack authorization, channel confirmation, signed events, alert and acknowledgement, owner isolation, desktop/mobile controls and disable')
  } finally {await browser.close()}
}

async function exerciseDelivery({uri,binding,bankId,eventsUrl}) {
  require('tsx/cjs')
  const mongoose=require('mongoose')
  const {BankAccount,BankJob}=require('../server/models/FinancePaymentMatch.ts')
  const {healthSlackSweep}=require('../server/services/healthSlackWorker.ts')
  const {HealthSlack,healthSlackConfig}=require('../server/services/healthSlackTransport.ts')
  const posts=[]
  let at=+binding.since
  const transport=new HealthSlack(healthSlackConfig(),async(url,options)=>{
    const method=new URL(url).pathname.split('/').pop()
    if(method==='auth.test')return Response.json({ok:true,team_id:binding.team,user_id:'UBOT',bot_id:'BBOT'})
    if(method==='conversations.info')return Response.json({ok:true,channel:{id:binding.channel,is_channel:true,is_member:true}})
    assert.equal(method,'chat.postMessage')
    const post={...JSON.parse(options.body),ts:Math.floor(at/1000)+'.000001'}
    posts.push(post)
    return Response.json({ok:true,channel:binding.channel,ts:post.ts})
  },()=>at)
  await mongoose.connect(uri)
  try {
    await BankAccount.updateOne({_id:bankId,ownerId:binding.owner},{$set:{balanceSetting:{enabled:true,enabledSince:binding.since}}})
    await healthSlackSweep(transport,new Date(at))
    for(let i=1;i<=6;i++)await BankJob.collection.insertOne({ownerId:binding.owner,bankAccountId:new mongoose.Types.ObjectId(bankId),
      kind:'balance',jobId:'fixture-'+i,state:'failed',open:false,completedAt:new Date(at+i*1000)})
    at+=60000
    await healthSlackSweep(transport,new Date(at))
    assert.equal(posts.length,1)
    assert.match(posts[0].text,/取得状況が赤/)
    const stamp=String(Math.floor(Date.now()/1000))
    const data=JSON.stringify({type:'event_callback',team_id:binding.team,api_app_id:'AFIXTURE',event:{type:'message',subtype:'thread_broadcast',
      channel_type:'channel',channel:binding.channel,user:binding.recipient,text:'確認済み',ts:Math.floor(at/1000)+'.000002',thread_ts:posts[0].ts}})
    const signature='v0='+createHmac('sha256',process.env.OMF_HEALTH_SLACK_SIGNING_SECRET).update('v0:'+stamp+':'+data).digest('hex')
    const headers={'content-type':'application/json','x-slack-request-timestamp':stamp,'x-slack-signature':'v0='+'0'.repeat(64)}
    assert.equal((await fetch(eventsUrl,{method:'POST',headers,body:data})).status,401)
    const wrongTeam=JSON.stringify({...JSON.parse(data),team_id:'TOTHER'})
    headers['x-slack-signature']='v0='+createHmac('sha256',process.env.OMF_HEALTH_SLACK_SIGNING_SECRET).update('v0:'+stamp+':'+wrongTeam).digest('hex')
    assert.equal((await fetch(eventsUrl,{method:'POST',headers,body:wrongTeam})).status,200)
    const {HealthNotice}=require('../server/models/FinanceHealthAlert.ts')
    assert.equal(await HealthNotice.countDocuments({owner:binding.owner,generation:binding.generation,ackTs:{$exists:true}}),0)
    const receipt=await fetch(eventsUrl,{method:'POST',headers:{'content-type':'application/json','x-slack-request-timestamp':stamp,'x-slack-signature':signature},body:data})
    assert.equal(receipt.status,200)
    assert.equal((await receipt.json()).ok,true)
    at+=60000
    await healthSlackSweep(transport,new Date(at))
    return posts
  } finally { await mongoose.disconnect() }
}

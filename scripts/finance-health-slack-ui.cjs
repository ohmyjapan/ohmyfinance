const assert = require('node:assert/strict')
const { createHmac } = require('node:crypto')

// The build, database and signed events here belong to a disposable loopback fixture.
module.exports = async function({db,uri,call,token,other,primary,origin,pass}) {
  assert.equal(new URL(origin).hostname,'127.0.0.1')
  assert.equal(new URL(uri).hostname,'127.0.0.1')
  const route='/api/finance-health-slack'
  assert.equal((await call(route)).status,401)
  assert.equal((await call(route,{token})).data.available,true)
  const bank=(await call('/api/finance-payments/bank/accounts',{token,method:'POST',body:{name:'テスト銀行'}})).data.account
  const browser=await require('puppeteer-core').launch({executablePath:process.env.OMF_HEALTH_TEST_CHROME,headless:true,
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
    await page.waitForSelector(panel+' > summary',{visible:true})
    await page.focus(panel+' > summary');await page.keyboard.press('Enter')
    const button=async label=>{
      const handle=await page.waitForFunction((s,text)=>[...document.querySelectorAll(s+' button')].find(b=>!b.disabled && b.innerText===text),{},panel,label)
      await handle.asElement().click()
    }
    await button('Slackを接続')
    await page.waitForSelector(panel+' code',{visible:true})
    const code=await page.$eval(panel+' code',n=>n.textContent)
    const stamp=String(Math.floor(Date.now()/1000))
    assert.match(code,/^\/omf-connect [a-f0-9]{36}$/)
    const body=new URLSearchParams({command:'/omf-connect',team_id:'TFIXTURE',api_app_id:'AFIXTURE',
      channel_id:'CFIXTURE',channel_name:'omf-fixture',user_id:'UFIXTURE',text:code.split(' ')[1]}).toString()
    const sig='v0='+createHmac('sha256',process.env.OMF_HEALTH_SLACK_SIGNING_SECRET).update('v0:'+stamp+':'+body).digest('hex')
    const send=signature=>fetch(origin+route+'/events',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded','x-slack-request-timestamp':stamp,'x-slack-signature':signature},body})
    assert.equal((await send('invalid')).status,401)
    assert.equal((await (await send(sig)).json()).response_type,'ephemeral')
    await button('更新')
    await page.waitForFunction(s=>document.querySelector(s+' a[href*="CFIXTURE"]')?.textContent==='#omf-fixture',{},panel)
    await button('このチャンネルで通知を受け取る')
    await page.waitForFunction(s=>document.querySelector(s)?.textContent.includes('Slack通知先'),{},panel)
    assert.equal((await call(route,{token:other})).data.enabled,false)
    const binding=await db.collection('healthsubscriptions').findOne({recipient:'UFIXTURE',enabled:true})
    const posts=await exerciseDelivery({uri,binding,bankId:bank.id,eventsUrl:origin+route+'/events'})
    assert.equal(posts.length,2)
    assert.equal(posts[1].thread_ts,posts[0].ts)
    await button('更新')
    await page.waitForSelector(panel+' ul li')
    await page.click(panel+' details > summary')
    await page.waitForSelector(panel+' ul li',{visible:true})
    const entries=await page.$$eval(panel+' ul li',items=>items.map(n=>n.innerText))
    assert.ok(entries.some(text=>text.includes('要対応') && text.includes('配信済み') && text.includes('確認済み')),entries.join('\n'))
    assert.deepEqual((await call(route,{token:other})).data.history,[])
    for (const width of [1280,390]) {
      await page.setViewport({width,height:900})
      assert.equal(await page.$eval(panel,n=>n.scrollWidth>n.clientWidth+1),false)
      if(process.env.OMF_HEALTH_TEST_OUTPUT) await (await page.$(section)).screenshot({path:require('node:path').join(process.env.OMF_HEALTH_TEST_OUTPUT,'slack-'+width+'.png')})
    }
    await button('通知を停止')
    await page.waitForFunction(s=>document.querySelector(s+' summary')?.textContent.includes('オフ'),{},panel)
    assert.equal((await call(route,{token})).data.enabled,false)
    pass('signed command and broadcast reply, worker delivery and acknowledgement in the original thread, owner isolation, desktop/mobile and disable')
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
    const receipt=await fetch(eventsUrl,{method:'POST',headers:{'content-type':'application/json','x-slack-request-timestamp':stamp,'x-slack-signature':signature},body:data})
    assert.equal(receipt.status,200)
    assert.equal((await receipt.json()).ok,true)
    at+=60000
    await healthSlackSweep(transport,new Date(at))
    return posts
  } finally { await mongoose.disconnect() }
}

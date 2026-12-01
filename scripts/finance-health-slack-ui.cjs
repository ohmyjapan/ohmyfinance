const assert = require('node:assert/strict')
const { createHmac } = require('node:crypto')

// Only synthetic tenants and a disposable loopback build. All bank schedules stay off.
module.exports = async function({db,call,token,other,primary,origin,pass}) {
  assert.equal(new URL(origin).hostname,'127.0.0.1')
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
    await db.collection('healthnotices').insertOne({_id:'synthetic-receipt',owner:binding.owner,generation:binding.generation,
      account:bank.id,kind:'bank',event:'red',at:Date.now(),status:'sent',ackAt:new Date()})
    await button('更新')
    await page.waitForSelector(panel+' ul li')
    await page.click(panel+' details > summary')
    await page.waitForSelector(panel+' ul li',{visible:true})
    assert.match(await page.$eval(panel+' ul li',n=>n.innerText),/要対応.*配信済み/)
    assert.deepEqual((await call(route,{token:other})).data.history,[])
    for (const width of [1280,390]) {
      await page.setViewport({width,height:900})
      assert.equal(await page.$eval(panel,n=>n.scrollWidth>n.clientWidth+1),false)
      if(process.env.OMF_HEALTH_TEST_OUTPUT) await (await page.$(section)).screenshot({path:require('node:path').join(process.env.OMF_HEALTH_TEST_OUTPUT,'slack-'+width+'.png')})
    }
    await button('通知を停止')
    await page.waitForFunction(s=>document.querySelector(s+' summary')?.textContent.includes('オフ'),{},panel)
    assert.equal((await call(route,{token})).data.enabled,false)
    pass('signed Slack callback, owner-scoped opt-in, exact account deep link, keyboard pairing, desktop/mobile and disable')
  } finally {await browser.close()}
}

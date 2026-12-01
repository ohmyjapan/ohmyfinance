import test from 'node:test'
import assert from 'node:assert/strict'
import {createHmac,createHash,randomBytes} from 'node:crypto'
import mongoose from 'mongoose'
import {MongoMemoryServer} from 'mongodb-memory-server'
import {HealthNotice,HealthSubscription,HealthTracking,HealthCardFact} from '../server/models/FinanceHealthAlert'
import {BankAccount,BankJob} from '../server/models/FinancePaymentMatch'
import {FinancialAccount} from '../server/models/Finance'
import {accountHealth,replaceCardJob} from '../server/services/financeAccountHealth'
import {changeSubscription,handleSlackEvent,pairSlackChannel,subscriptionStatus} from '../server/services/healthSlackSubscription'
import {healthSlackSweep} from '../server/services/healthSlackWorker'
import {HealthSlack,signedSlackRequest} from '../server/services/healthSlackTransport'
import configureSlackSetup from './fixtures/health-slack-setup.cjs'

const cfg = {team:'TFIXTURE',app:'AFIXTURE',token:'test',secret:'test',origin:'https://omf.invalid'}
const hour = 3600000
test('delivery verifies the workspace, exact channel and invited bot, including private and legacy conversations',async () => {
  const target='CSELECTED'
  let info:any={id:target,is_channel:true,is_member:true}, team=cfg.team
  const calls:string[]=[]
  const slack=new HealthSlack(cfg,async url=>{
    const request=new URL(String(url)), method=request.pathname.split('/').pop()!
    calls.push(method)
    if (method==='auth.test') return Response.json({ok:true,user_id:'UBOT',team_id:team})
    if (method==='conversations.info') return Response.json({ok:true,channel:info})
    assert.equal(method,'conversations.members')
    const second=!!request.searchParams.get('cursor')
    return Response.json({ok:true,members:second?['UBOT']:['UMEMBER'],response_metadata:{next_cursor:second?'':'next'}})
  })
  assert.equal((await slack.verify(target,'UPAIRED')).bot,'UBOT')
  for (const invalid of [{id:'CWRONG'},{is_member:false},{is_archived:true},{is_ext_shared:true},{is_mpim:true}]) {
    info={id:target,is_channel:true,is_member:true,...invalid}
    await assert.rejects(slack.verify(target,'UPAIRED'))
  }
  info={id:target,is_channel:true,is_private:true}
  assert.equal((await slack.verify(target,'UPAIRED')).bot,'UBOT')
  assert.equal(calls.filter(c=>c==='conversations.members').length,2)
  team='TOTHER';await assert.rejects(slack.verify(target,'UPAIRED'))
  team=cfg.team;info={id:'DLEGACY',user:'UPAIRED',is_im:true}
  assert.equal((await slack.verify('DLEGACY','UPAIRED')).bot,'UBOT')
  await assert.rejects(slack.verify('DLEGACY','UOTHER'))
})
test('Slack raw payload signature and five-minute clock window',() => {
  const t='1800000000', body='{"type":"event_callback"}'
  const sig='v0='+createHmac('sha256',cfg.secret).update('v0:'+t+':'+body).digest('hex')
  assert.equal(signedSlackRequest(body,t,sig,cfg.secret,Number(t)*1000),true)
  assert.equal(signedSlackRequest(body,t,sig,cfg.secret,Number(t)*1000+301000),false)
  assert.equal(signedSlackRequest(body+' ',t,sig,cfg.secret,Number(t)*1000),false)
})

test('paired owners, durable timeline, acknowledgement, delivery uncertainty and recovery', {timeout:240000}, async t => {
  const setup = configureSlackSetup()
  t.after(setup.close)
  const db = await MongoMemoryServer.create({instance:{ip:'127.0.0.1',launchTimeout:90000}})
  t.after(async () => {await mongoose.disconnect(); await db.stop()})
  await mongoose.connect(db.getUri('health_fixture'))
  await Promise.all([HealthNotice,HealthSubscription,HealthTracking,HealthCardFact].map(m => m.init()))
  Object.assign(process.env,{OMF_HEALTH_SLACK_ENABLED:'1',OMF_HEALTH_SLACK_TEAM:cfg.team,OMF_HEALTH_SLACK_APP:cfg.app,
    OMF_HEALTH_SLACK_BOT_TOKEN:cfg.token,OMF_HEALTH_SLACK_SIGNING_SECRET:cfg.secret,OMF_HEALTH_PUBLIC_ORIGIN:cfg.origin})
  const owner = new mongoose.Types.ObjectId(), other = new mongoose.Types.ObjectId()
  const primaryChannel = 'CPRIMARY', recipient='UPRIMARY'
  const sent: any[] = []
  let loseReceipt = false, rateLimit = false, hideMessages = false, revoked = false, stamp = 0, clock = Date.now()
  const slack = new HealthSlack(cfg,async (url,options) => {
    const path = new URL(String(url)), method=path.pathname.split('/').pop()
    const args = options?.body ? JSON.parse(String(options.body)) : Object.fromEntries(path.searchParams)
    const json = (data:any) => Response.json({ok:true,...data})
    if (method === 'auth.test') return revoked ? Response.json({ok:false,error:'token_revoked'}) : json({team_id:cfg.team,user_id:'UBOT'})
    if (method === 'conversations.info') return json({channel:{id:args.channel,is_channel:true,is_private:args.channel==='GOTHER',is_member:true}})
    if (method === 'conversations.history' || method === 'conversations.replies')
      return json({messages:hideMessages ? [] : sent.filter(m=>m.channel===args.channel && (args.ts ? (m.ts===args.ts || m.thread_ts===args.ts) : !m.thread_ts)),
        has_more:false,response_metadata:{next_cursor:''},is_limited:hideMessages})
    assert.equal(method,'chat.postMessage')
    if (rateLimit) {rateLimit=false;return new Response('',{status:429,headers:{'retry-after':'600'}})}
    const ts='1800000000.'+String(++stamp).padStart(6,'0')
    sent.push({...args,ts,user:'UBOT'})
    if (loseReceipt) {loseReceipt=false;throw Error('receipt lost')}
    return json({channel:args.channel,ts})
  },()=>clock)
  const payload = (text:string,channel=primaryChannel,user=recipient,thread?:string) => ({
    api_app_id:cfg.app,team_id:cfg.team,event:{type:'message',channel_type:channel.startsWith('G')?'group':'channel',channel,user,text,ts:'1800000000.990001',thread_ts:thread}
  })
  async function pair(id:mongoose.Types.ObjectId,channel:string,user:string) {
    // A valid pending command from the earlier pilot, before browser OAuth was deployed.
    const code=randomBytes(18).toString('hex')
    await HealthSubscription.updateOne({owner:id},{$set:{pendingHash:createHash('sha256').update(code).digest('hex'),
      pendingTeam:cfg.team,pendingUntil:new Date(Date.now()+600000)}},{upsert:true})
    await assert.rejects(changeSubscription(String(id),'confirm'))
    const fields={command:'/omf-connect',text:code,channel_id:channel,channel_name:'omf-fixture',user_id:user,team_id:cfg.team,api_app_id:cfg.app}
    for (const invalid of [{channel_id:'DDIRECT'},{team_id:'TOTHER'},{api_app_id:'AOTHER'}])
      assert.equal(await pairSlackChannel(new URLSearchParams({...fields,...invalid}),cfg),false)
    assert.equal(await pairSlackChannel(new URLSearchParams(fields),cfg),true)
    assert.equal(await pairSlackChannel(new URLSearchParams({...fields,channel_id:'CWRONG'}),cfg),false)
    const seen=await subscriptionStatus(String(id))
    assert.equal(seen.pendingUser,user)
    assert.equal(seen.pendingChannel,channel)
    await assert.rejects(changeSubscription(String(id),'confirm',true,{channel:'CWRONG',user}))
    revoked=true
    await assert.rejects(changeSubscription(String(id),'confirm',true,{channel,user},slack),(e:any)=>e.statusCode===422)
    revoked=false
    await changeSubscription(String(id),'confirm',true,{channel,user},slack)
    assert.equal((await subscriptionStatus(String(id))).recipient,user)
  }
  await pair(owner,primaryChannel,recipient); await pair(other,'GOTHER','UOTHER')
  const since=Date.now()+1000
  const enable={enabled:true,enabledSince:new Date(since)}
  const bank=await BankAccount.create({ownerId:owner,name:'営業 12345678',schedule:enable,balanceSetting:enable})
  await BankAccount.create({ownerId:other,name:'営業 12345678'})
  const sweep=(at:number)=>{clock=at;return healthSlackSweep(slack,new Date(at))}
  let n=0
  const job=async (at:number,state:string,kind='balance') => {await BankJob.collection.insertOne({ownerId:owner,bankAccountId:bank._id,
    kind,state,jobId:'bank-'+(++n),completedAt:new Date(at),open:false})}
  await sweep(since)
  assert.equal(sent.length,0)
  await job(since+hour,'failed'); await sweep(since+hour)
  assert.equal(sent.length,1)
  assert.equal(sent[0].channel,primaryChannel)
  assert.match(sent[0].text,/残高.*1回/)
  assert.doesNotMatch(sent[0].text,/12345678/)
  await handleSlackEvent(payload('確認済み','GOTHER','UOTHER',sent[0].ts),cfg)
  await handleSlackEvent(payload('確認済み',primaryChannel,'UOTHER',sent[0].ts),cfg)
  await handleSlackEvent(payload('確認済み','GOTHER',recipient,sent[0].ts),cfg)
  assert.equal(await HealthNotice.countDocuments({ackTs:{$exists:true}}),0)
  await handleSlackEvent(payload('確認済み',primaryChannel,recipient,sent[0].ts),cfg)
  await handleSlackEvent(payload('確認済み',primaryChannel,recipient,sent[0].ts),cfg)
  await sweep(since+hour+1)
  assert.equal(sent.length,2)
  assert.equal(sent[1].thread_ts,sent[0].ts)
  for (let i=2;i<=6;i++) {await job(since+i*hour,'failed');await sweep(since+i*hour)}
  assert.equal(sent.length,3)
  assert.match(sent[2].text,/残高.*6回/)
  assert.equal(sent[2].thread_ts,undefined)
  await handleSlackEvent(payload('確認済み',primaryChannel,recipient,sent[0].ts),cfg)
  assert.equal(await HealthNotice.countDocuments({ackTs:{$exists:true}}),1)
  for(let i=7;i<=10;i++){await job(since+i*hour,'complete');await sweep(since+i*hour)}
  assert.equal(sent.length,3)
  await job(since+11*hour,'complete');loseReceipt=true;await sweep(since+11*hour)
  assert.equal(sent.length,4)
  assert.equal(sent[3].thread_ts,sent[2].ts)
  assert.equal((await subscriptionStatus(String(owner))).issue,'uncertain')
  hideMessages=true;await sweep(since+12*hour)
  assert.equal((await subscriptionStatus(String(owner))).issue,'uncertain')
  assert.equal(sent.length,4)
  hideMessages=false;await sweep(since+13*hour)
  assert.equal(sent.length,4)
  assert.equal((await subscriptionStatus(String(owner))).issue,null)
  await sweep(since+48*hour)
  assert.equal(sent.length,4)
  rateLimit=true
  await sweep(since+48*hour+1)
  assert.equal(sent.length,4)
  assert.equal((await subscriptionStatus(String(owner))).issue,'delayed')
  await sweep(since+48*hour+300000)
  assert.equal(sent.length,4)
  await sweep(since+49*hour)
  assert.equal(sent.length,5)
  assert.match(sent[4].text,/明細.*48時間/)
  const dashboard=await accountHealth(String(owner),since+49*hour)
  const tracked:any=await HealthTracking.findOne({owner,account:String(bank._id)}).lean()
  assert.deepEqual(tracked.lanes.map((l:any)=>l.signal),dashboard.accounts[0].lanes.map(l=>l.signal))
  assert.equal(sent.filter(m=>m.channel==='GOTHER').length,0)
  await changeSubscription(String(owner),'disable')
  await sweep(since+72*hour)
  assert.equal(sent.length,5)

  // New card; rapid completions and immediate slot reuse while the alert worker is offline.
  await pair(other,'GOTHER','UOTHER')
  const cardStart=since+72*hour
  const card = await FinancialAccount.create({ownerId:other,name:'業務',provider:'aplus',primaryCard:'1234',
    cardIdentifiers:['1234'],autoSync:{enabled:true,enabledSince:new Date(cardStart)}})
  for(let i=0;i<6;i++) {
    await FinancialAccount.updateOne({_id:card._id},{$set:{jobId:'card-'+i,jobState:i?'complete':'failed',jobFinishedAt:new Date(cardStart+(i+1)*hour)}})
    await replaceCardJob({_id:card._id},{$set:{jobId:'queued-'+i,jobState:'queued'}})
  }
  await Promise.all([sweep(cardStart+7*hour),sweep(cardStart+7*hour)])
  const cardEvents:any[]=await HealthNotice.find({owner:other,kind:'card'}).sort({at:1}).lean()
  assert.deepEqual(cardEvents.map(e=>e.event),['yellow','recovery'])
  assert.equal(sent.filter(m=>m.channel==='GOTHER').length,1)
  assert.equal(await HealthCardFact.countDocuments({owner:other,account:card._id}),6)
  assert.equal(await BankJob.countDocuments(),n)

  // The client turns notifications on during an existing outage. Both lanes are visible
  // in one channel post. Disabling only statements keeps the balance incident in that same thread.
  await changeSubscription(String(other),'disable')
  const enrollAt=cardStart+50*hour
  const settings={enabled:true,enabledSince:new Date(enrollAt-36*hour)}
  await BankAccount.updateOne({_id:bank._id},{$set:{schedule:settings,balanceSetting:settings}})
  for(let i=32;i>0;i--) await job(enrollAt-i*hour,'failed')
  await job(enrollAt-hour,'failed','retrieve')
  await pair(owner,primaryChannel,recipient)
  await HealthSubscription.updateOne({owner},{$set:{since:new Date(enrollAt)}})
  const beforePilot=sent.length
  await sweep(enrollAt+1)
  assert.equal(sent.length,beforePilot+1)
  const root=sent.at(-1)
  assert.match(root.text,/残高.*32回/)
  assert.match(root.text,/明細.*1回/)
  assert.equal(root.thread_ts,undefined)
  await BankAccount.updateOne({_id:bank._id},{$set:{'schedule.enabled':false}})
  await sweep(enrollAt+2)
  assert.equal(sent.at(-1).thread_ts,root.ts)
  assert.match(sent.at(-1).text,/明細.*監視停止/)
  await sweep(enrollAt+3)
  assert.equal(sent.length,beforePilot+2)
  // No orphaned open account may notify after the registration itself is removed.
  await BankAccount.deleteOne({_id:bank._id})
  await sweep(enrollAt+4)
  assert.equal(sent.length,beforePilot+2)
  assert.equal(await HealthTracking.countDocuments({owner,account:String(bank._id),generation:(await HealthSubscription.findOne({owner}))?.generation}),0)
  const firstBank=await BankAccount.create({ownerId:owner,name:'新規口座',balanceSetting:{enabled:true,enabledSince:new Date(enrollAt)}})
  revoked=true
  await sweep(enrollAt+49*hour)
  assert.equal((await subscriptionStatus(String(owner))).issue,'reconnect')
  assert.equal((await subscriptionStatus(String(owner))).history[0].account,String(firstBank._id))
  assert.equal(sent.length,beforePilot+2)
  await changeSubscription(String(owner),'disable')
  revoked=false;await sweep(enrollAt+50*hour)
  assert.equal(sent.length,beforePilot+2)
})

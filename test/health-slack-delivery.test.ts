import test from 'node:test'
import assert from 'node:assert/strict'
import mongoose from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { BankAccount, BankJob } from '../server/models/FinancePaymentMatch'
import { HealthNotice, HealthSubscription, HealthTracking } from '../server/models/FinanceHealthAlert'
import { HealthSlack } from '../server/services/healthSlackTransport'
import { healthSlackSweep } from '../server/services/healthSlackWorker'
import { handleSlackEvent } from '../server/services/healthSlackSubscription'

const cfg={team:'TTEST',app:'ATEST',origin:'https://omf.invalid',token:'test',secret:'test'}
const minute=60000
const channel='CPRIMARY',user='UPAIRED'
type Fault='refused'|'no-receipt'|'unreachable-history'|'lost-response'|'incomplete-history'|'revoked'|'ok'

test('delivery interruptions and early acknowledgements', {timeout:240000}, async t=>{
  const mongo=await MongoMemoryServer.create({instance:{ip:'127.0.0.1',launchTimeout:90000}})
  t.after(async()=>{await mongoose.disconnect();await mongo.stop()})
  await mongoose.connect(mongo.getUri('delivery_regression'))
  async function setup() {
    await HealthSubscription.updateMany({enabled:true},{$set:{enabled:false}})
    const owner=new mongoose.Types.ObjectId(),since=Date.now(),scope={owner,generation:'fixture'}
    const settings={enabled:true,enabledSince:new Date(since)}
    const subscribe=await HealthSubscription.create({...scope,enabled:true,since:new Date(since),team:cfg.team,channel,recipient:user})
    let banks=0
    const addBank=()=>BankAccount.create({ownerId:owner,name:'テスト口座 '+(++banks),schedule:settings,balanceSetting:settings})
    const bank=await addBank()
    const sent:any[]=[],attempts:any[]=[]
    let nth=0,clock=since
    const f={fault:'ok' as Fault,onVerify:async()=>{},onPost:async (_m:any)=>{}}
    const slack=new HealthSlack(cfg,async (url,opts)=>{
      const u=new URL(String(url)),method=u.pathname.split('/').pop()
      const args=opts?.body?JSON.parse(String(opts.body)):Object.fromEntries(u.searchParams)
      const ok=(v:any)=>Response.json({ok:true,...v})
      if (method==='auth.test') return ok({team_id:cfg.team,user_id:'UBOT',bot_id:'BBOT'})
      if (method==='conversations.info') {
        await f.onVerify()
        return ok({channel:{id:channel,is_channel:true,is_member:f.fault!=='revoked'}})
      }
      if (method==='conversations.history'||method==='conversations.replies') {
        if(f.fault==='unreachable-history') return Response.json({ok:false,error:'missing_scope'})
        if(f.fault==='incomplete-history') return ok({messages:[],has_more:true,response_metadata:{next_cursor:''}})
        const history=method==='conversations.replies'? sent.filter(m=>m.ts===args.ts || m.thread_ts===args.ts):sent.filter(m=>!m.thread_ts)
        return ok({messages:history,has_more:false,response_metadata:{next_cursor:''}})
      }
      assert.equal(method,'chat.postMessage')
      attempts.push(args)
      if(f.fault==='refused') return Response.json({ok:false,error:'restricted_action'})
      if(f.fault==='no-receipt') return new Response('',{status:503})
      const ts=Math.floor(clock/1000)+'.'+String(sent.length+1).padStart(6,'0')
      const m={...args,user:'UBOT',bot_id:'BBOT',ts}
      sent.push(m)
      await f.onPost(m)
      if(f.fault==='lost-response') throw Error('simulated lost response')
      return ok({channel,ts})
    },()=>clock)
    const sweep=async(n:number)=>{clock=since+n*minute;await healthSlackSweep(slack,new Date(clock))}
    const fail=(kind='balance',id=bank._id,at=1)=>BankJob.collection.insertOne({ownerId:owner,bankAccountId:id,kind,state:'failed',
      completedAt:new Date(since+at*minute),jobId:'job-'+(++nth),open:false})
    const reply=(ts:string,change:any={})=>({type:'event_callback',team_id:cfg.team,api_app_id:cfg.app,
      event:{type:'message',user,channel,channel_type:'channel',text:'確認済み',thread_ts:ts,ts:Math.floor(clock/1000)+'.990001',...change}})
    await sweep(0)
    return {f,scope,subscribe,addBank,bank,settings,sent,attempts,sweep,fail,reply}
  }
  for(const fault of ['refused','no-receipt'] as const) await t.test('eventual delivery after '+fault,async()=>{
    const x=await setup()
    await x.fail();x.f.fault=fault;await x.sweep(1)
    assert.equal(x.sent.length,0)
    x.f.fault='ok'
    for(const tick of [6,12,18,24,30]) await x.sweep(tick)
    assert.equal(x.sent.length,1)
    assert.equal(x.attempts.length,2)
    assert.match(x.attempts[0].client_msg_id,/^[a-f0-9-]{36}$/)
    assert.equal(x.attempts[0].client_msg_id,x.attempts[1].client_msg_id)
    assert.equal((await HealthNotice.findOne(x.scope))?.status,'sent')
  })
  await t.test('inaccessible or incomplete history never authorizes a second post',async()=>{
    const x=await setup()
    await x.fail();x.f.fault='lost-response';await x.sweep(1)
    for(const fault of ['unreachable-history','incomplete-history'] as const){
      x.f.fault=fault
      const offset=fault==='unreachable-history'?10:100
      for(const n of [0,15,30]) await x.sweep(offset+n)
    }
    assert.equal(x.attempts.length,1)
    x.f.fault='ok';await x.sweep(180)
    assert.equal((await HealthNotice.findOne(x.scope))?.status,'sent')
    assert.equal(x.attempts.length,1)
  })
  await t.test('restored access delivers the root and its held update in the original thread',async()=>{
    const x=await setup()
    await x.fail();x.f.fault='revoked';await x.sweep(1)
    assert.equal((await HealthNotice.findOne(x.scope))?.status,'reconnect')
    await x.fail('retrieve',x.bank._id,2);await x.sweep(2)
    x.f.fault='ok'
    for(const n of [5,10,15,25]) await x.sweep(n)
    assert.equal(x.sent.length,2)
    assert.equal(x.sent[0].thread_ts,undefined)
    assert.equal(x.sent[1].thread_ts,x.sent[0].ts)
    assert.equal((await HealthSubscription.findById(x.subscribe._id))?.issue,null)
  })
  await t.test('restart reconciles an interrupted claim before repeating an absent post',async()=>{
    const x=await setup()
    await x.fail();x.f.fault='no-receipt';await x.sweep(1)
    const notice=await HealthNotice.findOne(x.scope)
    // A process exit immediately after the request leaves the durable claim at sending.
    await HealthNotice.updateOne({_id:notice?._id},{$set:{status:'sending'},$unset:{retryAt:1,error:1,emptySince:1}})
    x.f.fault='ok'
    await x.sweep(10);await x.sweep(15)
    assert.equal(x.attempts.length,1)
    await x.sweep(20)
    assert.equal(x.attempts.length,2)
    assert.equal(x.sent.length,1)
    assert.equal((await HealthNotice.findById(notice?._id))?.status,'sent')
  })
  const originalTs='1796105400.140001'
  const signedEcho=(blocks:unknown)=>handleSlackEvent({team_id:cfg.team,api_app_id:cfg.app,event:{type:'message',subtype:'bot_message',
    channel,channel_type:'channel',app_id:cfg.app,bot_id:'BBOT',user:'UBOT',ts:originalTs,blocks}},cfg)
  await t.test('a late original receipt during the final lease renewal cancels the resend',async t=>{
    const x=await setup()
    await x.fail();x.f.fault='no-receipt';await x.sweep(1)
    await x.sweep(12)
    const first=await HealthNotice.findOne(x.scope)
    const update=HealthSubscription.updateOne.bind(HealthSubscription)
    let echoed=false
    t.mock.method(HealthSubscription,'updateOne',async (...args:any[])=>{
      const result=await (update as any)(...args)
      if (!echoed && args[1]?.$set?.leaseUntil) {
        const current=await HealthNotice.findOne(x.scope)
        if(current?.status==='sending' && current.claimId!==first?.claimId) {
          echoed=true
          await signedEcho(x.attempts[0].blocks)
        }
      }
      return result
    })
    x.f.fault='ok'
    await x.sweep(25)
    assert.equal(echoed,true)
    assert.equal(x.attempts.length,1)
    assert.equal((await HealthNotice.findOne(x.scope))?.ts,originalTs)
  })
  await t.test('a receipt and human reply survive a refused retry of an earlier ambiguous post',async()=>{
    const x=await setup()
    await x.fail();x.f.fault='no-receipt';await x.sweep(1)
    await x.sweep(12)
    x.f.fault='refused';await x.sweep(25)
    const notice=await HealthNotice.findOne(x.scope)
    assert.equal(notice?.status,'delayed')
    await handleSlackEvent(x.reply(originalTs),cfg)
    await x.sweep(25)
    await signedEcho(x.attempts[0].blocks)
    x.f.fault='ok';await x.sweep(30)
    const settled=await HealthNotice.findById(notice?._id)
    assert.equal(settled?.status,'sent')
    assert.equal(settled?.ts,originalTs)
    assert.equal(settled?.ackActor,user)
    assert.deepEqual(x.sent.map(m=>m.thread_ts),[originalTs])
  })
  await t.test('a fenced worker preserves pending tracking for accounts it did not scan',async()=>{
    const x=await setup()
    const other=await x.addBank()
    await x.sweep(1)
    const scope={...x.scope,account:String(other._id),kind:'bank'}
    await HealthNotice.create({...scope,_id:'unvisited',event:'yellow',root:'unvisited',at:Date.now(),status:'pending',lanes:[]})
    await x.fail('balance',x.bank._id,2)
    x.f.onVerify=async()=>{await HealthSubscription.updateOne({_id:x.subscribe._id},{$set:{lease:'new-worker'}})}
    await x.sweep(3)
    assert.ok(await HealthTracking.exists(scope))
    assert.equal((await HealthNotice.findById('unvisited'))?.status,'pending')
    assert.equal(x.sent.length,0)
    const left=await HealthNotice.findOne({...x.scope,account:String(x.bank._id)})
    assert.notEqual(left?.status,'sending')
  })
  for(const broadcast of [false,true]) await t.test('ack before Slack receipt; broadcast='+broadcast,async()=>{
    const x=await setup()
    x.f.onPost=async m=>{
      if(m.thread_ts) return
      const args=broadcast?{subtype:'thread_broadcast'}:{}
      for(const extra of [{user:'UOTHER'},{channel:'COTHER'},{subtype:'message_changed'},args,args])
        await handleSlackEvent(x.reply(m.ts,extra),cfg)
    }
    await x.fail();await x.sweep(1);await x.sweep(6)
    const root=await HealthNotice.findOne({...x.scope,event:'yellow'})
    assert.equal(root?.ackActor,user)
    assert.equal(x.sent.filter(m=>m.thread_ts===root?.ts).length,1)
  })
  await t.test('only the signed event for our bot, channel and thread settles a lost receipt',async()=>{
    const x=await setup()
    const observed:Array<string|undefined>=[]
    x.f.fault='lost-response'
    x.f.onPost=async m=>{
      const notice=()=>HealthNotice.findOne({...x.scope,event:'yellow'})
      const echo={...m,type:'message',subtype:'bot_message',user:undefined,app_id:cfg.app,channel_type:'channel'}
      const send=(changes:Record<string,unknown>)=>handleSlackEvent({team_id:cfg.team,api_app_id:cfg.app,event:{...echo,...changes}},cfg)
      for(const wrong of [{app_id:'ADIFFERENT'},{channel:'COTHER'},{bot_id:'BOTHER'},{bot_id:'BOTHER',user:'UBOT'},{thread_ts:'1800000000.000001'}]){
        await send(wrong)
        observed.push((await notice())?.status)
      }
      await send({})
      observed.push((await notice())?.status)
      await send({})
      observed.push((await notice())?.status)
    }
    await x.fail();await x.sweep(1);await x.sweep(30)
    assert.deepEqual(observed,['sending','sending','sending','sending','sending','sent','sent'])
    assert.equal(x.attempts.length,1)
    assert.equal((await HealthNotice.findOne(x.scope))?.ts,x.sent[0].ts)
  })
})

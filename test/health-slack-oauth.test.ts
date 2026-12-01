import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import mongoose from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server'
import configureSlackSetup from './fixtures/health-slack-setup.cjs'
import { HealthSlackConnect } from '../server/models/HealthSlackConnect'
import { HealthSubscription } from '../server/models/FinanceHealthAlert'
import { finishSlackOAuth, pendingSlackConfig, slackScopes, slackSetupReady, startSlackOAuth, subscriptionSlackConfig } from '../server/services/healthSlackOAuth'
import { changeSubscription, subscriptionStatus } from '../server/services/healthSlackSubscription'
import { HealthSlack } from '../server/services/healthSlackTransport'
import { BankAccount, BankJob } from '../server/models/FinancePaymentMatch'
import { healthSlackSweep } from '../server/services/healthSlackWorker'
import { publish, mergedManifest, verifyBrowserOrigin } from '../scripts/finance-health-slack-setup.cjs'

test('operator checks the actual customer callback before enabling setup',async()=>{
  await verifyBrowserOrigin('https://omf.invalid',async()=>new Response(null,{status:303,headers:{location:'/?slack=denied#collection-slack-settings'}}))
  await assert.rejects(verifyBrowserOrigin('https://omf.invalid',async()=>new Response('Static site',{status:200})))
  await assert.rejects(verifyBrowserOrigin('https://omf.invalid',async()=>new Response(null,{status:303,headers:{location:'/login'}})))
})

test('operator publication preserves existing app settings and checks the current manifest before writing', async () => {
  const origin = 'https://omf.invalid/api/finance-health-slack/oauth', events = 'https://events.omf.invalid/api/finance-health-slack/events'
  let manifest:any = {display_information:{name:'Existing'},features:{slash_commands:[{command:'/existing',url:'https://existing.invalid'}]},
    oauth_config:{redirect_urls:['https://existing.invalid/return'],scopes:{bot:['chat:write']}},settings:{org_deploy_enabled:false}}
  const methods:string[] = []
  const call = async(method:string,args:any) => {
    methods.push(method)
    assert.equal(args.app_id,'AFIXTURE')
    if (method === 'export') return {manifest:structuredClone(manifest)}
    if (method === 'update') manifest = JSON.parse(args.manifest)
    return {ok:true}
  }
  const receipt = await publish(call,'AFIXTURE',origin,events)
  assert.deepEqual(methods,['export','validate','export','update','export'])
  assert.equal(receipt.manifest.features.slash_commands[0].command,'/existing')
  assert.equal(receipt.manifest.settings.org_deploy_enabled,false)
  assert.ok(receipt.manifest.oauth_config.redirect_urls.includes('https://existing.invalid/return'))
  methods.length=0
  await publish(call,'AFIXTURE',origin,events)
  assert.deepEqual(methods,['export','export'])
  assert.throws(()=>mergedManifest({settings:{event_subscriptions:{request_url:'https://other.invalid'}}},origin,events))
  let reads=0,wrote=false
  await assert.rejects(publish(async(method:string)=>{
    if (method==='export') return {manifest:{display_information:{name:String(++reads)}}}
    if (method==='update') wrote=true
    return {ok:true}
  },'AFIXTURE',origin,events))
  assert.equal(wrote,false)
})

test('OAuth binds the browser and owner, verifies the grant and retains the active destination until confirmation', {timeout:120000}, async t => {
  const setup = configureSlackSetup()
  t.after(setup.close)
  const db = await MongoMemoryServer.create({instance:{ip:'127.0.0.1',launchTimeout:60000}})
  t.after(async()=>{await mongoose.disconnect();await db.stop()})
  await mongoose.connect(db.getUri('slack_oauth'))
  await Promise.all([HealthSlackConnect.init(),HealthSubscription.init()])
  const owner = String(new mongoose.Types.ObjectId()), other = String(new mongoose.Types.ObjectId())
  const cookie = randomBytes(32).toString('hex')
  const original = readFileSync(setup.file,'utf8')
  writeFileSync(setup.file,'{}')
  assert.equal(slackSetupReady(),false)
  assert.equal((await subscriptionStatus(owner)).ready,false)
  await assert.rejects(startSlackOAuth(owner,cookie))
  await assert.rejects(changeSubscription(owner,'start'))
  assert.equal(await HealthSlackConnect.countDocuments(),0)
  writeFileSync(setup.file,original)
  assert.equal(slackSetupReady(),true)
  const authorization = new URL((await startSlackOAuth(owner,cookie)).url)
  assert.equal(authorization.origin,'https://slack.com')
  assert.equal(authorization.searchParams.get('redirect_uri'),'https://omf.invalid/api/finance-health-slack/oauth')
  const state = authorization.searchParams.get('state')!
  let exchanges = 0
  let invited = false
  const posts:any[] = []
  const request:typeof fetch = async (url,options) => {
    const method = new URL(String(url)).pathname.split('/').pop()
    if (method === 'oauth.v2.access') {
      exchanges++
      const code = new URLSearchParams(String(options?.body)).get('code')
      const second = code === 'third'
      return Response.json({ok:true,app_id:'AFIXTURE',team:{id:second?'TSECOND':'TNEW'},authed_user:{id:second?'UOTHER':'UNEW'},token_type:'bot',
        access_token:'xoxb-'+code,scope:[...slackScopes,'commands'].join(','),incoming_webhook:{channel_id:second?'CSECOND':'CNEW'}})
    }
    const authorization = new Headers(options?.headers).get('authorization')
    const second = authorization === 'Bearer xoxb-third'
    const legacy = authorization === 'Bearer test'
    if (method === 'auth.test') return Response.json({ok:true,team_id:legacy?'TFIXTURE':second?'TSECOND':'TNEW',user_id:'UBOT'})
    if (method === 'chat.postMessage') {
      posts.push({authorization,...JSON.parse(String(options?.body))})
      return Response.json({ok:true,channel:posts.at(-1).channel,ts:'1800000000.'+String(posts.length).padStart(6,'0')})
    }
    assert.equal(method,'conversations.info')
    return Response.json({ok:true,channel:{id:legacy?'CLEGACY':second?'CSECOND':'CNEW',is_channel:true,is_member:invited,name:'new-alerts'}})
  }
  await assert.rejects(finishSlackOAuth(state,'first',randomBytes(32).toString('hex'),request))
  assert.equal(exchanges,0)
  await finishSlackOAuth(state,'first',cookie,request)
  assert.equal(exchanges,1)
  await assert.rejects(finishSlackOAuth(state,'first',cookie,request))
  assert.equal(exchanges,1)
  const status = await subscriptionStatus(owner)
  assert.equal(status.enabled,false)
  assert.equal(status.pendingChannel,'CNEW')
  assert.equal(status.pendingUser,'UNEW')
  assert.equal((await subscriptionStatus(other)).pendingChannel,null)
  assert.doesNotMatch(JSON.stringify(status),/xoxb-|sealedToken|clientSecret/)
  const pending:any = await HealthSubscription.findOne({owner}).lean()
  await assert.rejects(pendingSlackConfig(other,pending))
  const staged = await pendingSlackConfig(owner,pending)
  assert.equal(staged.config.token,'xoxb-first')
  await assert.rejects(changeSubscription(owner,'confirm',false,{channel:'COTHER',user:'UNEW'}))
  await assert.rejects(changeSubscription(owner,'confirm',false,{channel:'CNEW',user:'UNEW'},new HealthSlack(staged.config,request)),(error:any)=>error.statusCode===422)
  assert.equal((await subscriptionStatus(owner)).pendingChannel,'CNEW')
  invited = true
  await changeSubscription(owner,'confirm',false,{channel:'CNEW',user:'UNEW'},new HealthSlack(staged.config,request))
  const active:any = await HealthSubscription.findOne({owner}).select('+sealedSlackToken').lean()
  assert.equal(active.team,'TNEW')
  assert.equal(active.enabled,true)
  assert.equal(active.pendingInstallation,undefined)
  assert.equal(subscriptionSlackConfig(active)?.token,'xoxb-first')
  assert.throws(()=>subscriptionSlackConfig({...active,owner:other}))
  assert.throws(()=>subscriptionSlackConfig({...active,team:'TWRONG'}))
  assert.doesNotMatch(JSON.stringify(await HealthSubscription.findOne({owner}).lean()),/xoxb-first|sealedSlackToken/)
  const otherAuth = new URL((await startSlackOAuth(other,cookie)).url)
  await finishSlackOAuth(otherAuth.searchParams.get('state')!,'third',cookie,request)
  const otherPending:any = await HealthSubscription.findOne({owner:other}).lean()
  const otherConfig = await pendingSlackConfig(other,otherPending)
  await changeSubscription(other,'confirm',false,{channel:'CSECOND',user:'UOTHER'},new HealthSlack(otherConfig.config,request))
  const since=Date.now()+1000, hour=3600000
  const legacyOwner=String(new mongoose.Types.ObjectId())
  await HealthSubscription.create({owner:legacyOwner,team:'TFIXTURE',channel:'CLEGACY',recipient:'ULEGACY',
    generation:'legacy-production-shape',since:new Date(since),enabled:true})
  const banks:any[]=[]
  for (const id of [owner,other,legacyOwner]) banks.push(await BankAccount.create({ownerId:id,name:'Fixture account',
    balanceSetting:{enabled:true,enabledSince:new Date(since)}}))
  const previousFetch = globalThis.fetch
  globalThis.fetch = request
  try {
    await healthSlackSweep(undefined,new Date(since))
    for (const bank of banks) await BankJob.collection.insertOne({ownerId:bank.ownerId,bankAccountId:bank._id,
      kind:'balance',state:'failed',jobId:String(bank._id),completedAt:new Date(since+hour),open:false})
    await healthSlackSweep(undefined,new Date(since+hour))
    await healthSlackSweep(undefined,new Date(since+hour))
  } finally { globalThis.fetch = previousFetch }
  assert.equal(posts.length,3)
  assert.deepEqual(posts.map(p=>[p.authorization,p.channel]).sort(),[['Bearer test','CLEGACY'],['Bearer xoxb-first','CNEW'],['Bearer xoxb-third','CSECOND']])
  assert.equal(exchanges,2)
  const next = new URL((await startSlackOAuth(owner,cookie)).url)
  assert.equal((await subscriptionStatus(owner)).enabled,true)
  assert.equal((await subscriptionStatus(owner)).channel,'CNEW')
  const fresh = new URL((await startSlackOAuth(owner,cookie)).url)
  await assert.rejects(finishSlackOAuth(next.searchParams.get('state')!,'stale',cookie,request))
  assert.equal(exchanges,2)
  const freshState = fresh.searchParams.get('state')!
  const race = await Promise.allSettled([finishSlackOAuth(freshState,'second',cookie,request),finishSlackOAuth(freshState,'second',cookie,request)])
  assert.equal(race.filter(r=>r.status==='fulfilled').length,1)
  assert.equal(exchanges,3)
  assert.equal(subscriptionSlackConfig(await HealthSubscription.findOne({owner}).select('+sealedSlackToken').lean())?.token,'xoxb-first')
  await changeSubscription(owner,'disable')
  assert.equal((await subscriptionStatus(owner)).enabled,false)
  const expired = new URL((await startSlackOAuth(other,cookie)).url)
  await HealthSlackConnect.updateMany({owner:other},{$set:{expiresAt:new Date(0)}})
  await assert.rejects(finishSlackOAuth(expired.searchParams.get('state')!,'expired',cookie,request))
  assert.equal(exchanges,3)
  const receipt=JSON.parse(original)
  delete receipt.manifest.features.slash_commands
  writeFileSync(setup.file,JSON.stringify(receipt))
  assert.equal(slackSetupReady(),true)
  delete receipt.distribution
  writeFileSync(setup.file,JSON.stringify(receipt))
  assert.equal(slackSetupReady(),false)
  await assert.rejects(startSlackOAuth(owner,cookie))
  receipt.distribution={mode:'workspace',team:'TONLY'}
  writeFileSync(setup.file,JSON.stringify(receipt))
  const restricted=new URL((await startSlackOAuth(owner,cookie)).url)
  assert.equal(restricted.searchParams.get('team'),'TONLY')
  await assert.rejects(finishSlackOAuth(restricted.searchParams.get('state')!,'wrong-workspace',cookie,request))
  assert.equal((await subscriptionStatus(owner)).pendingChannel,null)
  const badCredentials=new URL((await startSlackOAuth(owner,cookie)).url)
  const errors:string[]=[]
  const previousError=console.error
  console.error=(...values:any[])=>errors.push(values.join(' '))
  try {
    await assert.rejects(finishSlackOAuth(badCredentials.searchParams.get('state')!,'bad-client',cookie,
      async()=>Response.json({ok:false,error:'bad_client_secret'})),(error:any)=>error.outcome==='operator')
  } finally {console.error=previousError}
  assert.deepEqual(errors,['[Finance] Slack OAuth exchange failed: bad_client_secret'])
  assert.equal(slackSetupReady(),false)
  await assert.rejects(startSlackOAuth(other,cookie))
  receipt.verifiedAt=new Date(Date.now()+1000).toISOString()
  writeFileSync(setup.file,JSON.stringify(receipt))
  assert.equal(slackSetupReady(),true)
})

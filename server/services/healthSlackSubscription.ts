import { randomBytes, createHash } from 'node:crypto'
import { createError } from 'h3'
import { HealthNotice, HealthSubscription, HealthTracking } from '../models/FinanceHealthAlert'
import { HealthAck } from '../models/FinanceHealthAck'
import { eventKey } from './healthAlertTimeline'
import { healthSlackConfig, HealthSlack, SlackFailure, type SlackConfig } from './healthSlackTransport'
import { pendingSlackConfig, slackSetupReady, subscriptionSlackConfig } from './healthSlackOAuth'

const hash = (code: string) => createHash('sha256').update(code).digest('hex')
const channelId = /^[CG][A-Z0-9]+$/
const retrying = ['pending','delayed','reconnect']
const awaitingReceipt = ['sending','uncertain',...retrying]
const pendingFields = { pendingHash:1, pendingUntil:1, pendingTeam:1, pendingUser:1, pendingChannel:1, pendingChannelName:1, pendingInstallation:1 }
export async function subscriptionStatus(owner: string) {
  const config = healthSlackConfig()
  const sub: any = await HealthSubscription.findOne({owner}).select('+sealedSlackToken').lean()
  const pending = sub?.pendingUntil > new Date() && (sub.pendingInstallation || sub.pendingTeam === config?.team)
  let active = false
  try { active = !!sub?.enabled && !!subscriptionSlackConfig(sub) } catch {}
  const scope = {owner,generation:sub?.generation}
  const [outstanding,latest] = sub?.enabled ? await Promise.all([
    HealthNotice.exists({...scope,status:{$in:['pending','delayed','sending']}}),
    HealthNotice.find({...scope,status:{$nin:['superseded','history']}}).sort({at:-1,_id:-1}).limit(5)
      .select('kind account event at status ackAt').lean(),
  ]) : [false,[]]
  const ready = slackSetupReady()
  return { available:active || ready, ready, enabled:!!sub?.enabled, recipient:sub?.enabled ? sub.recipient : null,
    channel:sub?.enabled ? sub.channel : null, channelName:sub?.enabled ? sub.channelName : null,
    pendingChannel:pending && channelId.test(sub.pendingChannel || '') ? sub.pendingChannel : null,
    pendingChannelName:pending ? sub.pendingChannelName : null,
    pendingTeam:pending ? sub.pendingTeam : null,
    pendingUser:pending && channelId.test(sub.pendingChannel || '') ? sub.pendingUser : null, pending:!!pending, team:sub?.enabled ? sub.team : sub?.pendingTeam || config?.team || null,
    shareNames:!!sub?.shareNames, since:sub?.enabled ? sub.since : null, lastSent:sub?.lastSent ?? null, lastSweep:sub?.lastSweep ?? null,
    issue:sub?.issue || null, queued:!!outstanding,
    history:latest.map((n:any)=>({id:String(n._id),kind:n.kind,account:n.account,event:n.event,at:n.at,status:n.status,ackAt:n.ackAt ?? null})) }
}
export async function changeSubscription(owner:string, action:string, shareNames = false, destination?: { channel:string; user:string }, verifier?:HealthSlack) {
  if (action === 'disable') {
    const old=await HealthSubscription.findOneAndUpdate({owner},{$set:{enabled:false},$unset:{...pendingFields, sealedSlackToken:1, generation:1, issue:1, channel:1, channelName:1, recipient:1, lease:1, leaseUntil:1}})
    if (old?.generation) await HealthAck.deleteMany({owner,generation:old.generation})
    return subscriptionStatus(owner)
  }
  let config = healthSlackConfig()
  const now = new Date()
  if (action !== 'confirm') throw createError({statusCode:400,statusMessage:'Unknown action'})
  if (typeof destination?.channel !== 'string' || !channelId.test(destination.channel) || typeof destination.user !== 'string' || !/^[UW][A-Z0-9]+$/.test(destination.user))
    throw createError({statusCode:409,statusMessage:'Confirm the channel shown in OMF'})
  const match={owner,pendingUser:destination.user,pendingChannel:destination.channel}
  const pending:any = await HealthSubscription.findOne({...match,pendingUntil:{$gt:now}}).select('+pendingHash').lean()
  if (!pending) throw createError({statusCode:409,statusMessage:'Pairing confirmation has expired or is incomplete'})
  const staged = pending.pendingInstallation ? await pendingSlackConfig(owner,pending) : null
  config = staged?.config || config
  if (!config || pending.pendingTeam !== config.team) throw createError({statusCode:503,statusMessage:'Slack alerts are not configured'})
  let name:string | undefined
  try {
    name=(await (verifier ?? new HealthSlack(config)).verify(destination.channel,destination.user)).name
  } catch (error) {
    throw createError({statusCode:error instanceof SlackFailure && error.kind==='reconnect' ? 422 : 503,statusMessage:'Unable to verify Slack channel access'})
  }
  const pendingIdentity = pending.pendingInstallation ? {pendingInstallation:pending.pendingInstallation} : {pendingHash:pending.pendingHash}
  const sub = await HealthSubscription.findOneAndUpdate({...match,...pendingIdentity,pendingTeam:config.team,pendingUntil:{$gt:new Date()}},[
    {$set:{enabled:true,team:config.team,recipient:'$pendingUser',channel:'$pendingChannel',channelName:name ? {$literal:name} : '$pendingChannelName',since:now,
      shareNames, generation:randomBytes(16).toString('hex'),...(staged ? {sealedSlackToken:{$literal:staged.sealedToken}} : {})}},
    {$unset:[...Object.keys(pendingFields),'issue','lastSent','lastSweep','lease','leaseUntil']},
  ])
  if (!sub) throw createError({statusCode:409,statusMessage:'Pairing confirmation has expired or is incomplete'})
  if (sub.generation) await HealthAck.deleteMany({owner,generation:sub.generation})
  return subscriptionStatus(owner)
}

// Slack supplies the selected conversation and actor in the authenticated slash command.
// The owner confirms that exact conversation and actor in OMF before delivery is enabled.
export async function pairSlackChannel(form:URLSearchParams, config:Pick<SlackConfig,'team'|'app'>, now = new Date()) {
  const code = form.get('text')?.trim() || '', channel = form.get('channel_id') || '', user = form.get('user_id') || ''
  if (form.get('team_id') !== config.team || form.get('api_app_id') !== config.app || form.get('command') !== '/omf-connect' ||
      !channelId.test(channel) || !/^[UW][A-Z0-9]+$/.test(user) || !/^[a-f0-9]{36}$/.test(code)) return false
  const label = form.get('channel_name')?.trim().slice(0,80)
  const result = await HealthSubscription.updateOne({pendingHash:hash(code),pendingTeam:config.team,pendingUntil:{$gt:now},
    $or:[{pendingUser:{$exists:false}},{pendingUser:user,pendingChannel:channel}]},
    {$set:{pendingUser:user,pendingChannel:channel,pendingChannelName:label && label !== 'privategroup' ? label : ''}})
  return result.matchedCount === 1
}

// Called only after verification of Slack's signed envelope. Match the exact verified
// conversation and current alert; unrelated private messages are never stored.
export async function handleSlackEvent(payload:any, config: Pick<SlackConfig,'team'|'app'>) {
  const e = payload?.event
  if (payload.team_id !== config.team || payload.api_app_id !== config.app || e?.type !== 'message' ||
      !(e.channel_type === 'im' ? /^D[A-Z0-9]+$/.test(e.channel || '') : ['channel','group'].includes(e.channel_type) && channelId.test(e.channel || '')) ||
      !/^\d{10,}\.\d{6}$/.test(e.ts || '')) return
  if (e.bot_id) {
    if (!e.subtype || e.subtype==='bot_message') await acceptBotReceipt(e,config)
    return
  }
  if (!/^[UW][A-Z0-9]+$/.test(e.user || '') || (e.subtype && e.subtype!=='thread_broadcast') ||
      typeof e.text!=='string' || e.text.trim()!=='確認済み' || !/^\d{10,}\.\d{6}$/.test(e.thread_ts || '') || e.thread_ts===e.ts) return
  const subs = HealthSubscription.find({enabled:true,team:config.team,recipient:e.user,channel:e.channel}).lean().cursor()
  for await (const sub of subs as any) {
    const scope = {owner:sub.owner,generation:sub.generation}
    const active=await HealthTracking.distinct('root',scope)
    const roots=await HealthNotice.distinct('_id',{...scope,_id:{$in:active},event:{$in:['yellow','red']},
      $or:[{status:'sent',ts:e.thread_ts},{status:{$in:['sending','uncertain']}},
        {status:{$in:retrying},deliveryBot:{$type:'string',$ne:''}}]})
    if (!roots.length) continue
    const key=eventKey(String(sub.owner),sub.generation,e.channel,e.thread_ts)
    await HealthAck.updateOne({_id:key},{$setOnInsert:{...scope,thread:e.thread_ts,reply:e.ts,actor:e.user,roots}},{upsert:true})
    const match:any=await HealthNotice.findOne({...scope,_id:{$in:roots},ts:e.thread_ts,status:'sent'}).select('_id').lean()
    if (match) await settleHealthAck(sub,match._id,e.thread_ts)
  }
}

// A signed message from the verified bot is independent evidence of a Slack post,
// even when the Web API response was lost or channel thread history is unavailable.
async function acceptBotReceipt(e:any,config:Pick<SlackConfig,'team'|'app'>) {
  if (!Array.isArray(e.blocks) || (e.app_id && e.app_id!==config.app) || (e.bot_profile?.app_id && e.bot_profile.app_id!==config.app)) return
  const marker=e.blocks.find((b:any)=>b?.type==='section' && /^omf-health-[a-f0-9]{64}$/.test(b.block_id))?.block_id
  if (!marker || !/^B[A-Z0-9]+$/.test(e.bot_id)) return
  const filter={_id:marker.slice('omf-health-'.length),status:{$in:awaitingReceipt},
    deliveryThread:e.thread_ts && e.thread_ts!==e.ts ? e.thread_ts : '',
    ...(e.user ? {deliveryBot:e.user,$or:[{deliveryBotId:e.bot_id},{deliveryBotId:{$in:[null,'']}}]} : {deliveryBotId:e.bot_id})}
  const notice:any=await HealthNotice.findOne(filter).select('owner generation root event').lean()
  if (!notice) return
  const binding={owner:notice.owner,generation:notice.generation,enabled:true,team:config.team,channel:e.channel}
  const sub:any=await HealthSubscription.findOne(binding).lean()
  if (!sub) return
  const receipt=await HealthNotice.updateOne({...filter,owner:sub.owner,generation:sub.generation},{$set:{status:'sent',ts:e.ts},$unset:{error:1,retryAt:1,emptySince:1}})
  if (!receipt.modifiedCount) return
  await HealthSubscription.updateOne(binding,{$max:{lastSent:new Date(Number(e.ts)*1000)}})
  if (notice.root===notice._id) await settleHealthAck(sub,notice._id,e.ts)
}

export async function settleHealthAck(sub:any,root:string,thread:string) {
  const scope={owner:sub.owner,generation:sub.generation}
  const reply:any=await HealthAck.findOne({...scope,thread,roots:root,actor:sub.recipient}).lean()
  if (!reply) return
  const accepted:any=await HealthNotice.findOneAndUpdate({...scope,_id:root,root,ts:thread,status:'sent',event:{$in:['red','yellow']},
    $or:[{ackTs:{$exists:false}},{ackTs:reply.reply}]},
    {$set:{ackTs:reply.reply,ackActor:reply.actor,ackAt:new Date(Number(reply.reply)*1000)}},{new:true}).lean()
  if (accepted) await queueAcknowledgement(accepted)
  await HealthAck.deleteOne({_id:reply._id})
}

export async function flushHealthAcks(sub:any) {
  const scope={owner:sub.owner,generation:sub.generation}
  for await (const reply of HealthAck.find(scope).lean().cursor() as any) {
    const notices:any[]=await HealthNotice.find({...scope,_id:{$in:reply.roots}}).select('status ts').lean()
    const matched=notices.find(n=>n.status==='sent' && n.ts===reply.thread)
    if (matched) await settleHealthAck(sub,matched._id,reply.thread)
    else if (!notices.some(n=>awaitingReceipt.includes(n.status))) await HealthAck.deleteOne({_id:reply._id})
  }
}
export async function queueAcknowledgement(n:any) {
  await HealthNotice.updateOne({_id:eventKey(n._id,'ack')},{$setOnInsert:{owner:n.owner,generation:n.generation,
    account:n.account,kind:n.kind,at:+n.ackAt,event:'ack',root:n._id,lanes:[],status:'pending'}},{upsert:true})
}

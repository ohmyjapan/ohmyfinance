import { randomBytes, createHash } from 'node:crypto'
import { createError } from 'h3'
import { HealthNotice, HealthSubscription, HealthTracking } from '../models/FinanceHealthAlert'
import { eventKey } from './healthAlertTimeline'
import { healthSlackConfig, HealthSlack, SlackFailure, type SlackConfig } from './healthSlackTransport'

const hash = (code: string) => createHash('sha256').update(code).digest('hex')
const channelId = /^[CG][A-Z0-9]+$/
const pendingFields = { pendingHash:1, pendingUntil:1, pendingTeam:1, pendingUser:1, pendingChannel:1, pendingChannelName:1 }
export async function subscriptionStatus(owner: string) {
  const config = healthSlackConfig()
  const sub: any = await HealthSubscription.findOne({owner}).lean()
  const pending = sub?.pendingUntil > new Date() && sub.pendingTeam === config?.team
  const scope = {owner,generation:sub?.generation}
  const [outstanding,latest] = sub?.enabled ? await Promise.all([
    HealthNotice.exists({...scope,status:{$in:['pending','delayed','sending']}}),
    HealthNotice.find({...scope,status:{$nin:['superseded','history']}}).sort({at:-1,_id:-1}).limit(5)
      .select('kind account event at status ackAt').lean(),
  ]) : [false,[]]
  return { available:!!config, enabled:!!sub?.enabled, recipient:sub?.enabled ? sub.recipient : null,
    channel:sub?.enabled ? sub.channel : null, channelName:sub?.enabled ? sub.channelName : null,
    pendingChannel:pending && channelId.test(sub.pendingChannel || '') ? sub.pendingChannel : null,
    pendingChannelName:pending ? sub.pendingChannelName : null,
    pendingUser:pending && channelId.test(sub.pendingChannel || '') ? sub.pendingUser : null, pending:!!pending, team:config?.team ?? null,
    shareNames:!!sub?.shareNames, since:sub?.enabled ? sub.since : null, lastSent:sub?.lastSent ?? null, lastSweep:sub?.lastSweep ?? null,
    issue:sub?.issue || null, queued:!!outstanding,
    history:latest.map((n:any)=>({id:String(n._id),kind:n.kind,account:n.account,event:n.event,at:n.at,status:n.status,ackAt:n.ackAt ?? null})) }
}
export async function changeSubscription(owner:string, action:string, shareNames = false, destination?: { channel:string; user:string }, verifier?:HealthSlack) {
  if (action === 'disable') {
    await HealthSubscription.updateOne({owner},{$set:{enabled:false},$unset:{...pendingFields, generation:1, issue:1, channel:1, channelName:1, recipient:1, lease:1, leaseUntil:1}})
    return subscriptionStatus(owner)
  }
  const config = healthSlackConfig()
  if (!config) throw createError({statusCode:503,statusMessage:'Slack alerts are not configured'})
  const now = new Date()
  if (action === 'start') {
    const code = randomBytes(18).toString('hex')
    await HealthSubscription.updateOne({owner},{$set:{pendingHash:hash(code),pendingTeam:config.team,pendingUntil:new Date(+now+10*60000)},$unset:{pendingUser:1,pendingChannel:1,pendingChannelName:1}},{upsert:true})
    return { ...await subscriptionStatus(owner), code:'/omf-connect '+code }
  }
  if (action !== 'confirm') throw createError({statusCode:400,statusMessage:'Unknown action'})
  if (typeof destination?.channel !== 'string' || !channelId.test(destination.channel) || typeof destination.user !== 'string' || !/^[UW][A-Z0-9]+$/.test(destination.user))
    throw createError({statusCode:409,statusMessage:'Confirm the channel shown in OMF'})
  const match={owner,pendingTeam:config.team,pendingUser:destination.user,pendingChannel:destination.channel}
  const pending:any = await HealthSubscription.findOne({...match,pendingUntil:{$gt:now}}).select('+pendingHash').lean()
  if (!pending) throw createError({statusCode:409,statusMessage:'Pairing confirmation has expired or is incomplete'})
  let name:string | undefined
  try {
    name=(await (verifier ?? new HealthSlack(config)).verify(destination.channel,destination.user)).name
  } catch (error) {
    throw createError({statusCode:error instanceof SlackFailure && error.kind==='reconnect' ? 422 : 503,statusMessage:'Unable to verify Slack channel access'})
  }
  const sub = await HealthSubscription.findOneAndUpdate({...match,pendingHash:pending.pendingHash,pendingUntil:{$gt:new Date()}},[
    {$set:{enabled:true,team:config.team,recipient:'$pendingUser',channel:'$pendingChannel',channelName:name ? {$literal:name} : '$pendingChannelName',since:now,
      shareNames, generation:randomBytes(16).toString('hex')}},
    {$unset:[...Object.keys(pendingFields),'issue','lastSent','lastSweep','lease','leaseUntil']},
  ])
  if (!sub) throw createError({statusCode:409,statusMessage:'Pairing confirmation has expired or is incomplete'})
  return subscriptionStatus(owner)
}

// Slack supplies the selected conversation and actor in the authenticated slash command.
// The owner confirms that exact conversation and actor in OMF before delivery is enabled.
export async function pairSlackChannel(form:URLSearchParams, config:SlackConfig, now = new Date()) {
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
export async function handleSlackEvent(payload:any, config: SlackConfig) {
  const e = payload?.event
  if (payload.team_id !== config.team || payload.api_app_id !== config.app || e?.type !== 'message' ||
      !(e.channel_type === 'im' ? /^D[A-Z0-9]+$/.test(e.channel || '') : ['channel','group'].includes(e.channel_type) && channelId.test(e.channel || '')) ||
      !/^[UW][A-Z0-9]+$/.test(e.user || '') ||
      !/^\d{10,}\.\d{6}$/.test(e.ts || '') || e.subtype || e.bot_id || typeof e.text !== 'string') return
  if (e.text.trim() !== '確認済み' || !e.thread_ts) return
  const subs = HealthSubscription.find({enabled:true,team:config.team,recipient:e.user,channel:e.channel}).lean().cursor()
  for await (const sub of subs as any) {
    const scope = {owner:sub.owner,generation:sub.generation}
    const notice:any = await HealthNotice.findOne({...scope,status:'sent',ts:e.thread_ts,event:{$in:['yellow','red']}}).lean()
    if (!notice) continue
    if (!await HealthTracking.exists({...scope,account:notice.account,kind:notice.kind,root:notice._id})) continue
    // The first accepted reply atomically identifies the acknowledgement, even across a crash
    // before its receipt is enqueued. Retried Slack events repair that gap idempotently.
    const ack:any = await HealthNotice.findOneAndUpdate({_id:notice._id,...scope,$or:[{ackTs:{$exists:false}},{ackTs:e.ts}]},
      {$set:{ackTs:e.ts,ackActor:e.user,ackAt:new Date(Number(e.ts)*1000)}},{new:true}).lean()
    if (ack) await queueAcknowledgement(ack)
    return
  }
}
export async function queueAcknowledgement(n:any) {
  await HealthNotice.updateOne({_id:eventKey(n._id,'ack')},{$setOnInsert:{owner:n.owner,generation:n.generation,
    account:n.account,kind:n.kind,at:+n.ackAt,event:'ack',root:n._id,lanes:[],status:'pending'}},{upsert:true})
}

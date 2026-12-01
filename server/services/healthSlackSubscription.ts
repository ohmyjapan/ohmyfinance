import { randomBytes, createHash } from 'node:crypto'
import { createError } from 'h3'
import { HealthNotice, HealthSubscription, HealthTracking } from '../models/FinanceHealthAlert'
import { eventKey } from './healthAlertTimeline'
import { healthSlackConfig, type SlackConfig } from './healthSlackTransport'

const hash = (code: string) => createHash('sha256').update(code).digest('hex')
const pendingFields = { pendingHash:1, pendingUntil:1, pendingUser:1, pendingChannel:1 }
export async function subscriptionStatus(owner: string) {
  const config = healthSlackConfig()
  const sub: any = await HealthSubscription.findOne({owner}).lean()
  const pending = sub?.pendingUntil > new Date()
  const scope = {owner,generation:sub?.generation}
  const [outstanding,latest] = sub?.enabled ? await Promise.all([
    HealthNotice.exists({...scope,status:{$in:['pending','delayed','sending']}}),
    HealthNotice.find({...scope,status:{$nin:['superseded','history']}}).sort({at:-1,_id:-1}).limit(5)
      .select('kind account event at status ackAt').lean(),
  ]) : [false,[]]
  return { available:!!config, enabled:!!sub?.enabled, recipient:sub?.enabled ? sub.recipient : null,
    pendingUser:pending ? sub.pendingUser || null : null, pending:!!pending, team:config?.team ?? null,
    shareNames:!!sub?.shareNames, since:sub?.enabled ? sub.since : null, lastSent:sub?.lastSent ?? null, lastSweep:sub?.lastSweep ?? null,
    issue:sub?.issue || null, queued:!!outstanding,
    history:latest.map((n:any)=>({id:String(n._id),kind:n.kind,account:n.account,event:n.event,at:n.at,status:n.status,ackAt:n.ackAt ?? null})) }
}
export async function changeSubscription(owner:string, action:string, shareNames = false) {
  if (action === 'disable') {
    await HealthSubscription.updateOne({owner},{$set:{enabled:false},$unset:{...pendingFields, generation:1, issue:1, channel:1, recipient:1, lease:1, leaseUntil:1}})
    return subscriptionStatus(owner)
  }
  const config = healthSlackConfig()
  if (!config) throw createError({statusCode:503,statusMessage:'Slack alerts are not configured'})
  const now = new Date()
  if (action === 'start') {
    const code = randomBytes(18).toString('hex')
    await HealthSubscription.updateOne({owner},{$set:{pendingHash:hash(code),pendingUntil:new Date(+now+10*60000)},$unset:{pendingUser:1,pendingChannel:1}},{upsert:true})
    return { ...await subscriptionStatus(owner), code:'OMF '+code,
      link:'https://slack.com/app_redirect?app='+encodeURIComponent(config.app)+'&team='+encodeURIComponent(config.team) }
  }
  if (action !== 'confirm') throw createError({statusCode:400,statusMessage:'Unknown action'})
  const sub = await HealthSubscription.findOneAndUpdate({owner,pendingUntil:{$gt:now},pendingUser:{$type:'string'},pendingChannel:{$type:'string'}},[
    {$set:{enabled:true,team:config.team,recipient:'$pendingUser',channel:'$pendingChannel',since:now,
      shareNames, generation:randomBytes(16).toString('hex')}},
    {$unset:[...Object.keys(pendingFields),'issue','lastSent','lastSweep','lease','leaseUntil']},
  ])
  if (!sub) throw createError({statusCode:409,statusMessage:'Pairing confirmation has expired or is incomplete'})
  return subscriptionStatus(owner)
}

// Called only after verification of Slack's signed envelope. Match the exact verified
// conversation and current alert; unrelated private messages are never stored.
export async function handleSlackEvent(payload:any, config: SlackConfig, now = new Date()) {
  const e = payload?.event
  if (payload.team_id !== config.team || payload.api_app_id !== config.app || e?.type !== 'message' ||
      e.channel_type !== 'im' || !/^D[A-Z0-9]+$/.test(e.channel || '') || !/^[UW][A-Z0-9]+$/.test(e.user || '') ||
      !/^\d{10,}\.\d{6}$/.test(e.ts || '') || e.subtype || e.bot_id || typeof e.text !== 'string') return
  const code = /^OMF ([a-f0-9]{36})$/.exec(e.text.trim())
  if (code && !e.thread_ts) {
    await HealthSubscription.updateOne({pendingHash:hash(code[1]),pendingUntil:{$gt:now},pendingUser:{$exists:false}},
      {$set:{pendingUser:e.user,pendingChannel:e.channel}})
    return
  }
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

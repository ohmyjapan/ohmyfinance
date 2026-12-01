import { randomUUID } from 'node:crypto'
import { HealthNotice, HealthSubscription, HealthTracking } from '../models/FinanceHealthAlert'
import { alertTimeline, eventKey, type LaneHistory, type Transition } from './healthAlertTimeline'
import { ownerHistories, drainHealthFacts } from './healthAlertSources'
import { HealthSlack, SlackFailure, alertText, slackPostId } from './healthSlackTransport'
import { flushHealthAcks, queueAcknowledgement, settleHealthAck } from './healthSlackSubscription'
import { subscriptionSlackConfig } from './healthSlackOAuth'

const retryable = ['pending','delayed','reconnect']
const outstanding = [...retryable,'sending','uncertain']
const visibilityWaitMs = 10 * 60_000
const leaseMs = 2 * 60_000
interface Account { account:string; kind:string; name:string; histories:LaneHistory[] }

async function observe(sub:any, row:Account, now:number) {
  const scope = {owner:sub.owner,generation:sub.generation,account:row.account,kind:row.kind}
  const track:any = await HealthTracking.findOne(scope).lean()
  const epoch = JSON.stringify(row.histories.map(h => [h.kind,h.enabled,h.seed.since]))
  const changed = !!track && track.epoch !== epoch
  const since = changed ? now : track?.since ?? +sub.since
  const series = alertTimeline(sub.generation,row.kind+'-'+row.account,since,now,row.histories)
  let carryBase = track?.carryBase || '', carryRoot = track?.carryRoot || ''
  if (changed) {
    carryBase = ''; carryRoot = ''
    const baseline = series.transitions[0]
    const oldEpoch = JSON.parse(track.epoch)
    const continues = series.lanes.some((l,i) => ['yellow','red'].includes(l.signal) &&
      ['yellow','red'].includes(track.lanes[i]?.signal) && oldEpoch[i]?.[2] === row.histories[i].seed.since)
    const newlyRed = series.lanes.some((l,i) => l.signal === 'red' && track.lanes[i]?.signal !== 'red')
    if (continues && !newlyRed && baseline?.at === since && await HealthNotice.exists({_id:track.root,...scope,status:{$in:['sent',...outstanding]}})) {
      carryBase = baseline.id; carryRoot = track.root
    }
    await HealthNotice.updateMany({...scope,event:{$ne:'ack'},status:{$in:retryable},...(carryRoot ? {root:{$ne:carryRoot}} : {})},{$set:{status:'superseded'}})
    if (!series.root && track.root) {
      const id = eventKey(track.root,epoch,'stopped')
      series.transitions.push({id,at:now,event:'stopped',root:track.root,lanes:series.lanes})
    }
  }
  if (carryBase && carryRoot) {
    for (const t of series.transitions) if (t.root === carryBase) {
      t.root = carryRoot
      if (t.id === carryBase) t.event = 'stopped'
    }
    if (series.root === carryBase) series.root = carryRoot
  }
  const keys = series.transitions.map(t => t.id)
  const known = new Set(await HealthNotice.distinct('_id',{...scope,_id:{$in:keys}}))
  const added = series.transitions.filter(t => !known.has(t.id))
  if (added.length) {
    // A recovered outage while offline is recorded in full and announced once. If a
    // red root is still open, the destination gets a top-level alert with the latest counts.
    const latest = series.transitions[series.transitions.length-1]
    const selected = known.has(latest.id) ? undefined : added.find(t => t.id === series.root) ?? latest
    // Only collapse newly discovered offline history. A notice already queued for
    // delivery keeps its place while Slack is unavailable.
    for (const change of added) await storeChange(scope,change,selected?.id === change.id,series.lanes)
  }
  await HealthTracking.updateOne(scope,{$set:{epoch,since,checked:now,root:series.root,lanes:series.lanes,carryBase,carryRoot}},{upsert:true})
}
async function storeChange(scope:any, t:Transition, deliver:boolean, current:Transition['lanes']) {
  await HealthNotice.updateOne({_id:t.id},{$setOnInsert:{...scope,at:t.at,event:t.event,root:t.root,
    lanes:deliver ? current : t.lanes,status:deliver ? 'pending' : 'history'}},{upsert:true})
}

async function renewLease(binding: Record<string,unknown>) {
  const renewed = await HealthSubscription.updateOne({...binding,leaseUntil:{$gt:new Date()}},{$set:{leaseUntil:new Date(Date.now()+leaseMs)}})
  return renewed.matchedCount === 1
}

async function dispatch(sub:any, row:Account, slack:HealthSlack, now:Date, lease:string) {
  const scope = {owner:sub.owner,generation:sub.generation,account:row.account,kind:row.kind}
  const binding = {_id:sub._id,generation:sub.generation,enabled:true,team:slack.config.team,channel:sub.channel,recipient:sub.recipient,lease}
  const heldThreads = new Set<string>()
  const cursor = HealthNotice.find({...scope,status:{$in:outstanding}}).sort({at:1,createdAt:1,_id:1}).lean().cursor()
  for await (const n of cursor as any) {
    if (heldThreads.has(n.root)) continue
    if (!await renewLease(binding)) return
    let state: Record<string,unknown> = {_id:n._id,status:n.status,claimId:n.claimId ?? {$exists:false}}
    let reconciling = ['sending','uncertain'].includes(n.status)
    if (n.retryAt > now) {
      if (!reconciling) return
      heldThreads.add(n.root)
      continue
    }
    const root:any = n.root === n._id ? null : await HealthNotice.findOne({_id:n.root,...scope}).lean()
    if (n.event === 'ack' && (root?.status !== 'sent' || !root.ts)) continue
    // Intentional offline summaries can stand alone when their historical root
    // was never selected for delivery. Unresolved parents cannot supply a thread.
    if (n.root !== n._id && !root?.ts && !['history','superseded'].includes(root?.status)) continue
    const thread = n.deliveryThread ?? root?.ts ?? ''
    let posted = false
    let ts: string | null = null
    try {
      const {bot,botId} = await slack.verify(sub.channel,sub.recipient)
      if (reconciling) {
        ts = await slack.reconcile(sub.channel,n.deliveryBot || bot,n._id,thread,n.claimedAt ?? n.createdAt ?? new Date(n.at),
          n.deliveryBotId || (!n.deliveryBot || n.deliveryBot === bot ? botId : undefined))
        if (!await renewLease(binding)) return
        if (!ts && (!n.emptySince || +now - +n.emptySince < visibilityWaitMs)) {
          const emptySince = n.emptySince ?? now
          await HealthNotice.updateOne(state,{$set:{status:'uncertain',error:'uncertain',emptySince,retryAt:new Date(+emptySince+visibilityWaitMs)}})
          heldThreads.add(n.root)
          continue
        }
      }
      if (!ts) {
        // Names are opt-in. Generic labels still deep-link to the exact authorized account.
        const label = sub.shareNames ? row.name.replace(/[0-9０-９]+/g,'•') : row.kind === 'bank' ? '銀行口座' : 'カード口座'
        const text = alertText(n,label,slack.config)
        if (!await renewLease(binding)) return
        const claimId = randomUUID()
        const claim = await HealthNotice.updateOne(state,{$set:{status:'sending',claimId,claimedAt:now,
          deliveryBot:bot,deliveryBotId:botId || '',deliveryThread:thread},$unset:{emptySince:1,retryAt:1,error:1}})
        if (!claim.modifiedCount) continue
        state = {_id:n._id,status:'sending',claimId}
        if (!await renewLease(binding)) {
          // We still own this particular claim and haven't handed a request to Slack.
          const restore = reconciling
            ? {status:'uncertain',claimedAt:n.claimedAt ?? n.createdAt ?? new Date(n.at),deliveryBot:n.deliveryBot || bot,
              deliveryBotId:n.deliveryBotId || '',emptySince:n.emptySince}
            : {status:'pending'}
          await HealthNotice.updateOne(state,{$set:restore})
          return
        }
        // A delayed signed receipt can settle the original post during lease renewal.
        if (!await HealthNotice.exists(state)) continue
        reconciling = false
        posted = true
        const result = await slack.call('chat.postMessage',{channel:sub.channel,text,client_msg_id:slackPostId(n._id),
          blocks:[{type:'section',block_id:'omf-health-'+n._id,text:{type:'mrkdwn',text,verbatim:true}}],
          ...(thread ? {thread_ts:thread} : {}),unfurl_links:false,unfurl_media:false})
        if (result.channel !== sub.channel || !/^\d{10,}\.\d{6}$/.test(result.ts || '')) throw new SlackFailure('uncertain')
        ts = result.ts
      }
    } catch (cause) {
      const failure = cause instanceof SlackFailure ? cause : new SlackFailure('uncertain')
      const status = reconciling ? 'uncertain' : (!posted && failure.kind === 'uncertain' ? 'delayed' : failure.kind)
      const failed = await HealthNotice.updateOne(state,{$set:{status,error:reconciling ? failure.kind : status,
        retryAt:new Date(+now+failure.seconds*1000)}})
      if (!failed.matchedCount) continue
      if (status !== 'uncertain') return
      heldThreads.add(n.root)
      continue
    }
    const receipt = await HealthNotice.updateOne({...state,status:{$in:['sending','uncertain']}},{$set:{ts,status:'sent'},$unset:{error:1,retryAt:1,emptySince:1}})
    if (!receipt.matchedCount) continue
    await HealthSubscription.updateOne(binding,{$set:{lastSent:now}})
    if (n.root === n._id && ts && ['yellow','red'].includes(n.event)) await settleHealthAck(sub,n._id,ts)
  }
}

export async function healthSlackSweep(transport?:HealthSlack, now = new Date()) {
  await drainHealthFacts()
  subscriptions: for await (const candidate of HealthSubscription.find({enabled:true,...(transport ? {team:transport.config.team} : {})}).select('_id').lean().cursor()) {
    const lease = randomUUID()
    const sub:any = await HealthSubscription.findOneAndUpdate({_id:candidate._id,enabled:true,
      $or:[{leaseUntil:{$exists:false}},{leaseUntil:{$lt:new Date()}}]},{$set:{lease,leaseUntil:new Date(Date.now()+leaseMs)}},{new:true}).select('+sealedSlackToken').lean()
    if (!sub) continue
    const binding = {_id:sub._id,generation:sub.generation,enabled:true,lease}
    try {
      const config = transport?.config || subscriptionSlackConfig(sub)
      if (!config) {
        await HealthSubscription.updateOne(binding,{$set:{issue:'reconnect'}})
        continue
      }
      const slack = transport || new HealthSlack(config)
      const live = new Set<string>()
      for await (const row of ownerHistories(sub.owner,+sub.since,+now)) {
        if (!await renewLease(binding)) continue subscriptions
        live.add(row.kind+'-'+row.account)
        await observe(sub,row, +now)
        for await (const ack of HealthNotice.find({owner:sub.owner,generation:sub.generation,kind:row.kind,account:row.account,ackTs:{$exists:true}}).lean().cursor())
          await queueAcknowledgement(ack)
        await dispatch(sub,row,slack,now,lease)
      }
      if (!await renewLease(binding)) continue
      for await (const t of HealthTracking.find({owner:sub.owner,generation:sub.generation}).lean().cursor() as any) {
        if (live.has(t.kind+'-'+t.account)) continue
        if (!await renewLease(binding)) continue subscriptions
        const scope = {owner:sub.owner,generation:sub.generation,kind:t.kind,account:t.account}
        await HealthNotice.updateMany({...scope,status:{$in:outstanding}},{$set:{status:'superseded'}})
        await HealthTracking.deleteOne({_id:t._id,updatedAt:t.updatedAt})
      }
      await flushHealthAcks(sub)
      const pending:any = await HealthNotice.findOne({owner:sub.owner,generation:sub.generation,status:{$in:['uncertain','reconnect','delayed']}}).sort({updatedAt:-1}).lean()
      await HealthSubscription.updateOne(binding,{$set:{lastSweep:now,issue:pending?.error || pending?.status || null}})
    } catch {
      await HealthSubscription.updateOne(binding,{$set:{issue:'worker'}})
    } finally {
      await HealthSubscription.updateOne(binding,{$unset:{lease:1,leaseUntil:1}})
    }
  }
}

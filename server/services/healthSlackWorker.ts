import { randomUUID } from 'node:crypto'
import { HealthNotice, HealthSubscription, HealthTracking } from '../models/FinanceHealthAlert'
import { alertTimeline, eventKey, type LaneHistory, type Transition } from './healthAlertTimeline'
import { ownerHistories, drainHealthFacts } from './healthAlertSources'
import { HealthSlack, SlackFailure, alertText } from './healthSlackTransport'
import { queueAcknowledgement } from './healthSlackSubscription'

const retryable = ['pending','delayed']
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
    if (continues && !newlyRed && baseline?.at === since && await HealthNotice.exists({_id:track.root,...scope,status:'sent'})) {
      carryBase = baseline.id; carryRoot = track.root
    }
    await HealthNotice.updateMany({...scope,status:{$in:retryable}},{$set:{status:'superseded'}})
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
    if (selected) await HealthNotice.updateMany({...scope,event:{$ne:'ack'},status:{$in:retryable},_id:{$nin:[selected.id,series.root]}},
      {$set:{status:'superseded'}})
    for (const change of added) await storeChange(scope,change,selected?.id === change.id,series.lanes)
  }
  await HealthTracking.updateOne(scope,{$set:{epoch,since,checked:now,root:series.root,lanes:series.lanes,carryBase,carryRoot}},{upsert:true})
}
async function storeChange(scope:any, t:Transition, deliver:boolean, current:Transition['lanes']) {
  await HealthNotice.updateOne({_id:t.id},{$setOnInsert:{...scope,at:t.at,event:t.event,root:t.root,
    lanes:deliver ? current : t.lanes,status:deliver ? 'pending' : 'history'}},{upsert:true})
}

async function dispatch(sub:any, row:Account, slack:HealthSlack, now:Date, lease:string) {
  const scope = {owner:sub.owner,generation:sub.generation,account:row.account,kind:row.kind}
  const cursor = HealthNotice.find({...scope,status:{$in:['pending','delayed','uncertain','sending']},
    $or:[{retryAt:{$exists:false}},{retryAt:{$lte:now}}]}).sort({at:1}).lean().cursor()
  for await (const n of cursor as any) {
    const binding = { _id:sub._id,generation:sub.generation,enabled:true,team:slack.config.team,channel:sub.channel,recipient:sub.recipient,lease }
    if (!await HealthSubscription.exists(binding)) return
    if (n.event === 'ack' && !await HealthTracking.exists({...scope,root:n.root})) {
      await HealthNotice.updateOne({_id:n._id,status:{$in:retryable}},{$set:{status:'superseded'}})
      continue
    }
    const root:any = n.root === n._id ? null : await HealthNotice.findOne({_id:n.root,...scope}).lean()
    if (root && ['sending','uncertain','pending','delayed'].includes(root.status)) continue
    const thread = root?.ts || ''
    let posted = false
    try {
      const {bot} = await slack.verify(sub.channel,sub.recipient)
      let ts: string | null
      if (n.status === 'uncertain' || n.status === 'sending') {
        ts = await slack.reconcile(sub.channel,bot,n._id,thread,n.claimedAt ?? now)
        if (!ts) throw new SlackFailure('uncertain',300)
      } else {
        const claim = await HealthNotice.updateOne({_id:n._id,status:n.status},{$set:{status:'sending',claimedAt:now}})
        if (!claim.modifiedCount) continue
        if (!await HealthSubscription.exists(binding)) return
        // Names are opt-in. Generic labels still deep-link to the exact authorized account.
        const label = sub.shareNames ? row.name.replace(/[0-9０-９]+/g,'•') : row.kind === 'bank' ? '銀行口座' : 'カード口座'
        posted = true
        const text = alertText(n,label,slack.config)
        const result = await slack.call('chat.postMessage',{channel:sub.channel,text,
          blocks:[{type:'section',block_id:'omf-health-'+n._id,text:{type:'mrkdwn',text,verbatim:true}}],
          ...(thread ? {thread_ts:thread} : {}),unfurl_links:false,unfurl_media:false})
        if (result.channel !== sub.channel || !/^\d{10,}\.\d{6}$/.test(result.ts || '')) throw new SlackFailure('uncertain')
        ts = result.ts
      }
      await HealthNotice.updateOne({_id:n._id},{$set:{ts,status:'sent'},$unset:{error:1,retryAt:1}})
      await HealthSubscription.updateOne(binding,{$set:{lastSent:now}})
    } catch (cause) {
      const priorUncertain = ['uncertain','sending'].includes(n.status)
      const failure = cause instanceof SlackFailure && (posted || priorUncertain || cause.kind !== 'uncertain')
        ? cause : new SlackFailure(posted ? 'uncertain' : 'delayed')
      const status = priorUncertain ? 'uncertain' : failure.kind
      await HealthNotice.updateOne({_id:n._id,status:{$in:['sending','uncertain',...retryable]}},
        {$set:{status,error:failure.kind,retryAt:new Date(+now+failure.seconds*1000)}})
      await HealthSubscription.updateOne(binding,{$set:{issue:failure.kind}})
      if (failure.kind === 'delayed' || failure.kind === 'reconnect') return
    }
  }
}

export async function healthSlackSweep(slack:HealthSlack, now = new Date()) {
  await drainHealthFacts()
  for await (const candidate of HealthSubscription.find({enabled:true,team:slack.config.team}).select('_id').lean().cursor()) {
    const lease = randomUUID()
    const sub:any = await HealthSubscription.findOneAndUpdate({_id:candidate._id,enabled:true,
      $or:[{leaseUntil:{$exists:false}},{leaseUntil:{$lt:new Date()}}]},{$set:{lease,leaseUntil:new Date(Date.now()+leaseMs)}},{new:true}).lean()
    if (!sub) continue
    const binding = {_id:sub._id,generation:sub.generation,enabled:true,lease}
    try {
      const live = new Set<string>()
      for await (const row of ownerHistories(sub.owner,+sub.since,+now)) {
        const renewed = await HealthSubscription.updateOne(binding,{$set:{leaseUntil:new Date(Date.now()+leaseMs)}})
        if (!renewed.matchedCount) break
        live.add(row.kind+'-'+row.account)
        await observe(sub,row, +now)
        for await (const ack of HealthNotice.find({owner:sub.owner,generation:sub.generation,kind:row.kind,account:row.account,ackTs:{$exists:true}}).lean().cursor())
          await queueAcknowledgement(ack)
        await dispatch(sub,row,slack,now,lease)
      }
      for await (const t of HealthTracking.find({owner:sub.owner,generation:sub.generation}).lean().cursor() as any) {
        if (live.has(t.kind+'-'+t.account)) continue
        const scope = {owner:sub.owner,generation:sub.generation,kind:t.kind,account:t.account}
        await HealthNotice.updateMany({...scope,status:{$in:retryable}},{$set:{status:'superseded'}})
        await HealthTracking.deleteOne({_id:t._id})
      }
      const pending:any = await HealthNotice.findOne({owner:sub.owner,generation:sub.generation,status:{$in:['uncertain','reconnect','delayed']}}).sort({updatedAt:-1}).lean()
      await HealthSubscription.updateOne(binding,{$set:{lastSweep:now,issue:pending?.status || null}})
    } catch {
      await HealthSubscription.updateOne(binding,{$set:{issue:'worker'}})
    } finally {
      await HealthSubscription.updateOne(binding,{$unset:{lease:1,leaseUntil:1}})
    }
  }
}

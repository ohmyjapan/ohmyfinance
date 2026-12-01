import { BankAccount, BankJob } from '../models/FinancePaymentMatch'
import { FinancialAccount } from '../models/Finance'
import { HealthCardFact, HealthSubscription } from '../models/FinanceHealthAlert'
import { bankHealthAt, retiredCardFact } from './financeAccountHealth'
import { cardHealth, cardHealthProjection, recordRound } from './collectionHealth'
import { type LaneHistory, type LaneKind } from './healthAlertTimeline'

export async function drainHealthFacts() {
  const cursor = FinancialAccount.find({ 'pendingHealthFacts.0': { $exists: true } })
    .select('ownerId +pendingHealthFacts').lean().cursor()
  for await (const card of cursor as any) {
    const subscribed = await HealthSubscription.exists({owner:card.ownerId,enabled:true})
    for (const fact of card.pendingHealthFacts) {
      if (subscribed) await HealthCardFact.updateOne({ owner: card.ownerId, account: card._id, job: fact.job },
        { $setOnInsert: { at: fact.at, before: fact.before, after: fact.after } }, { upsert: true })
      await FinancialAccount.updateOne({ _id: card._id }, { $pull: { pendingHealthFacts: { job: fact.job } } })
    }
  }
}

async function bankHistory(bank: any, kind: LaneKind, since: number, now: number): Promise<LaneHistory> {
  const setting = kind === 'statement' ? bank.schedule : bank.balanceSetting
  const seed = await bankHealthAt(bank, kind, since)
  const result: LaneHistory = { kind, enabled: !!setting?.enabled, seed, rounds: [] }
  if (!result.enabled) return result
  const cursor = BankJob.find({ ownerId: bank.ownerId, bankAccountId: bank._id, kind: kind === 'statement' ? 'retrieve' : 'balance',
    completedAt: { $gt: new Date(since), $gte: new Date(seed.since), $lte: new Date(now) },
    state: { $in: ['complete','failed'] } }).select('state completedAt').sort({completedAt:1, _id:1}).lean().cursor()
  let state = seed
  for await (const job of cursor) {
    const at = +job.completedAt!
    state = recordRound(state, { at, state: job.state as 'complete' | 'failed' })
    result.rounds.push({ at, after: state, order: String(job._id) })
  }
  return result
}

export async function* ownerHistories(ownerId: any, since: number, now: number) {
  for await (const bank of BankAccount.find({ownerId}).select('ownerId name schedule balanceSetting createdAt').lean().cursor()) {
    yield { account: String(bank._id), kind: 'bank', name: bank.name, histories: await Promise.all([
      bankHistory(bank, 'statement', since, now), bankHistory(bank, 'balance', since, now),
    ]) }
  }
  // Read the slot and pending handoff before the archive so a concurrent drain or slot
  // replacement cannot open a gap between the two reads.
  for await (const card of FinancialAccount.find({ownerId}).select(cardHealthProjection+' +pendingHealthFacts').lean().cursor()) {
    const state = cardHealth(card), current = retiredCardFact(card, state)
    const filter = { owner: ownerId, account: card._id, 'after.since': state.since }
    const baseline = await HealthCardFact.findOne({ ...filter, at: { $lte: since } }).sort({at:-1,job:-1}).lean()
    const archive = await HealthCardFact.find({ ...filter, at: { $gt: since, $lte: now } }).sort({at:1,job:1}).lean()
    const facts = new Map<string, any>()
    for (const f of [baseline, ...archive, ...(card.pendingHealthFacts || []), current] as any[]) {
      if (f && f.after.since === state.since) facts.set(f.job, f)
    }
    const ordered = [...facts.values()].sort((a,b) => a.at-b.at || String(a.job).localeCompare(String(b.job)))
    const future = ordered.filter(f => f.at > since)
    const seed = ordered.filter(f => f.at <= since).pop()?.after ?? future[0]?.before ?? state
    yield { account: String(card._id), kind: 'card', name: card.name, histories: [{
      kind: 'statement', enabled: card.active !== false && card.autoSync?.enabled === true, seed,
      rounds: future.filter(f => f.at <= now).map(f => ({ at: f.at, after: f.after, order: f.job })),
    }] as LaneHistory[] }
  }
}

import { FinancialAccount } from '../models/Finance'
import { BankAccount, BankJob } from '../models/FinancePaymentMatch'
import { accountSignal, cardHealth, cardHealthProjection, laneView, outageMs, recordRound, recoveryRuns, startHealth, timestamp, type Round } from './collectionHealth'

// Card jobs share one slot. Fold its finished result into the account in the same write that
// reuses the slot. Reads of the current slot can show a completion immediately.
export async function replaceCardJob(filter: any, update: any) {
  for (;;) {
    const current: any = await FinancialAccount.findOne(filter).select(cardHealthProjection).lean()
    if (!current) return null
    const expected = { jobId: current.jobId ?? null, jobState: current.jobState ?? null }
    const next = await FinancialAccount.findOneAndUpdate({ $and: [filter, expected] }, {
      ...update, $set: { ...update.$set, statementHealth: cardHealth(current) },
      $unset: { ...update.$unset, jobFinishedAt: '' },
    }, { new: true })
    if (next) return next
  }
}

async function bankLane(account: any, kind: 'statement' | 'balance', now: number) {
  const setting = kind === 'statement' ? account.schedule : account.balanceSetting
  const since = timestamp(setting?.enabledSince || setting?.savedAt || account.createdAt)
  const health = startHealth(since)
  if (!setting?.enabled) return laneView(kind, false, health, now)
  const filter = { ownerId: account.ownerId, bankAccountId: account._id, kind: kind === 'statement' ? 'retrieve' : 'balance',
    completedAt: { $gte: new Date(since) }, state: { $in: ['complete', 'failed'] } }
  const cursor = BankJob.find(filter).select('state completedAt').sort({completedAt:-1, _id:-1}).lean().cursor()
  const rounds: Round[] = []
  let clean = 0, newer = 0
  try {
    for await (const job of cursor) {
      const at = timestamp(job.completedAt)
      if (!at) continue
      if (newer - at > outageMs) clean = 0
      clean = job.state === 'complete' ? clean + 1 : 0
      rounds.push({ at, state: job.state })
      newer = at
      // Five adjacent timely successes erase any earlier incident. Keep six entries for the visible log.
      if (clean >= recoveryRuns && rounds.length >= 6) break
    }
  } finally { await cursor.close() }
  return laneView(kind, true, rounds.reverse().reduce(recordRound, health), now)
}
export async function accountHealth(ownerId: string, now = Date.now()) {
  const [banks, cards] = await Promise.all([
    BankAccount.find({ownerId}).select('ownerId name createdAt schedule balanceSetting').sort({createdAt:1}).lean(),
    FinancialAccount.find({ownerId}).select(cardHealthProjection).sort({createdAt:1}).lean(),
  ])
  const bankRows = await Promise.all(banks.map(async bank => {
    const lanes = await Promise.all([bankLane(bank, 'statement', now), bankLane(bank, 'balance', now)])
    return { id:String(bank._id), kind:'bank', name:bank.name, last4:null, signal:accountSignal(lanes), lanes }
  }))
  const cardRows = cards.map(card => {
    const lane = laneView('statement', card.active !== false && card.autoSync?.enabled === true, cardHealth(card), now)
    const last4 = card.primaryCard?.match(/\d{4}$/)?.[0] ?? null
    return { id:String(card._id), kind:'card', name:card.name, last4, signal:lane.signal, lanes:[lane] }
  })
  return { checkedAt: now, accounts:[...bankRows, ...cardRows] }
}

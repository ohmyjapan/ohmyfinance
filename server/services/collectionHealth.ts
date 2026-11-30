export const outageMs = 48 * 60 * 60 * 1000
export const recoveryRuns = 5
const recentLimit = 6
export type Signal = 'green' | 'yellow' | 'red' | 'waiting' | 'off'
type Outcome = 'complete' | 'failed'
export interface Round { at: number; state: Outcome }
export interface Health {
  since: number
  lastSuccess: number | null
  failures: number
  recovery: number
  incident: boolean
  red: boolean
  recent: Round[]
}
export function timestamp(value: unknown): number {
  if (!value) return 0
  const ms = new Date(value as string).getTime()
  return Number.isFinite(ms) ? ms : 0
}
export function startHealth(since: number): Health {
  return { since, lastSuccess: null, failures: 0, recovery: 0, incident: false, red: false, recent: [] }
}
function overdue(health: Health, now: number) {
  const reference = health.lastSuccess ?? health.since
  return reference > 0 && now - reference > outageMs
}
export function recordRound(health: Health, round: Round): Health {
  if (!round.at || round.at < health.since) return health
  const late = overdue(health, round.at)
  const incident = health.incident || late
  const failed = round.state === 'failed'
  const failures = failed ? health.failures + 1 : 0
  const recovery = !failed && incident ? (late ? 1 : health.recovery + 1) : 0
  const recovered = recovery >= recoveryRuns
  return {
    since: health.since, lastSuccess: failed ? health.lastSuccess : round.at,
    failures, recovery: recovered ? 0 : recovery, incident: !recovered && (failed || incident),
    red: !recovered && (health.red || late || failures > recoveryRuns),
    recent: [round, ...health.recent].slice(0, recentLimit),
  }
}
export function laneView(kind: 'statement' | 'balance', enabled: boolean, health: Health, now: number) {
  const stale = enabled && overdue(health, now)
  const signal: Signal = !enabled ? 'off' : health.red || stale ? 'red' : health.incident ? 'yellow'
    : health.lastSuccess ? 'green' : 'waiting'
  return { kind, signal, stale, lastSuccess: health.lastSuccess, failures: health.failures,
    recovery: stale ? 0 : health.recovery, recent: health.recent }
}
export function accountSignal(lanes: ReturnType<typeof laneView>[]): Signal {
  // A pending first check keeps a partially verified account from claiming green.
  return (['red','yellow','waiting','green','off'] as const).find(s => lanes.some(l => l.signal === s)) ?? 'off'
}
export const cardHealthProjection = 'name primaryCard active autoSync jobId jobState jobSource jobRequestedAt jobLeaseUntil jobFinishedAt createdAt +statementHealth +aplusRunHistory'
export function cardHealth(account: any): Health {
  const epoch = timestamp(account.autoSync?.enabledSince)
  const stored = account.statementHealth as Health | undefined
  const reusable = stored && (!epoch || epoch === stored.since)
  const events = new Map<string, Round>()
  if (!reusable) {
    for (const event of account.aplusRunHistory || []) {
      if ((event.state === 'complete' || event.state === 'failed') && event.jobId && !events.has(event.jobId)) {
        const at = timestamp(event.at)
        if (at) events.set(event.jobId, { at, state: event.state })
      }
    }
  }
  if (account.jobSource !== 'recent' && account.jobId && ['complete', 'failed'].includes(account.jobState)) {
    // Older terminal reports renewed the lease for precisely three minutes in the same write.
    const at = timestamp(account.jobFinishedAt) || (timestamp(account.jobLeaseUntil) - 180_000)
    if (at > 0 && !events.has(account.jobId)) events.set(account.jobId, { at, state: account.jobState })
  }
  const rounds = [...events.values()].sort((a,b) => a.at - b.at)
  // Existing Amex records retain only their current job. Begin at the first evidence we actually have.
  const since = epoch || rounds[0]?.at || timestamp(account.jobRequestedAt) || timestamp(account.createdAt)
  return rounds.reduce(recordRound, reusable ? stored : startHealth(since))
}

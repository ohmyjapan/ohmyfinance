import { createHash } from 'node:crypto'
import { laneView, outageMs, type Health, type Signal } from './collectionHealth'

export type LaneKind = 'statement' | 'balance'
export interface LaneHistory {
  kind: LaneKind
  enabled: boolean
  seed: Health
  rounds: { at: number; order: string; after: Health }[]
}
export interface AlertLane {
  kind: LaneKind
  signal: Signal
  failures: number
  lastSuccess: number | null
  stale: boolean
}
export interface Transition { at: number; event: string; root: string; id: string; lanes: AlertLane[] }
export const eventKey = (...parts: (string | number)[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const problem = (s?: Signal) => s === 'yellow' || s === 'red'

// Replay terminal facts and clock deadlines. The same durable inputs produce the same
// event identifiers on a second sweep, including a sweep after process restart.
export function alertTimeline(generation: string, account: string, since: number, now: number, histories: LaneHistory[]) {
  const times = new Set<number>([since, now])
  const states = histories.map(h => h.seed)
  const offsets = histories.map(() => 0)
  for (const history of histories) {
    if (!history.enabled) continue
    for (const round of history.rounds) times.add(round.at)
    for (const health of [history.seed, ...history.rounds.map(r => r.after)]) {
      times.add(health.since)
      times.add((health.lastSuccess ?? health.since) + outageMs + 1)
    }
  }
  let previous: AlertLane[] = [], root = ''
  const transitions: Transition[] = []
  for (const at of [...times].filter(t => t >= since && t <= now).sort((a,b) => a-b)) {
    const view = () => histories.map((h,i) => {
      const { kind, signal, failures, lastSuccess, stale } = laneView(h.kind, h.enabled && at >= states[i].since, states[i], at)
      return { kind, signal, failures, lastSuccess, stale }
    })
    const compare = (lanes: AlertLane[], stamp: string) => {
      const changed = lanes.filter((l,i) => l.signal !== previous[i]?.signal)
      const opens = changed.filter(l => problem(l.signal))
      const clears = changed.filter(l => problem(previous.find(p => p.kind === l.kind)?.signal))
      let event = ''
      if (opens.some(l => l.signal === 'red')) event = 'red'
      else if (opens.length) event = root ? 'update' : 'yellow'
      else if (clears.length) event = 'recovery'
      if (event) {
        const id = eventKey(generation, account, at, stamp, event)
        if (event === 'red' || event === 'yellow') root = id
        transitions.push({ id, at, event, root, lanes })
      }
      previous = lanes
      if (!lanes.some(l => problem(l.signal))) root = ''
    }
    // Compare the observed state at this timestamp after all lanes have accepted their
    // completions, grouping simultaneous changes into one account notification.
    if (at === since) {
      for (let i=0;i<histories.length;i++) {
        const rounds = histories[i].rounds
        while (offsets[i] < rounds.length && rounds[offsets[i]].at <= at) states[i] = rounds[offsets[i]++].after
      }
      compare(view(),'baseline')
      continue
    }
    let more: boolean
    do {
      const ids: string[] = []
      more = false
      for (let i=0;i<histories.length;i++) {
        const rounds = histories[i].rounds
        if (rounds[offsets[i]]?.at === at) {
          const r = rounds[offsets[i]++]
          states[i] = r.after
          ids.push(r.order)
          if (rounds[offsets[i]]?.at === at) more = true
        }
      }
      compare(view(),ids.join('|'))
    } while (more)
  }
  return { transitions, root, lanes: previous }
}

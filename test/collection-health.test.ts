import test from 'node:test'
import assert from 'node:assert/strict'
import { accountSignal, cardHealth, laneView, recordRound, startHealth } from '../server/services/collectionHealth'

const hour = 3_600_000, start = Date.UTC(2026, 10, 1)
const check = (health: ReturnType<typeof startHealth>, at: number) => laneView('statement',true,health,at)
test('six distinct failures turn red and five uninterrupted successes restore green', () => {
  let state = startHealth(start)
  let at = start
  const run = (outcome: 'complete' | 'failed') => {
    at += hour
    state = recordRound(state,{at,state:outcome})
    return check(state,at)
  }
  assert.equal(check(state,at).signal,'waiting')
  assert.equal(run('complete').signal,'green')
  for (let i=1;i<=5;i++) assert.equal(run('failed').signal,'yellow')
  assert.equal(run('failed').signal,'red')
  for (let i=1;i<5;i++) assert.equal(run('complete').recovery,i)
  assert.equal(run('failed').recovery,0)
  for (let i=1;i<5;i++) assert.equal(run('complete').signal,'red')
  assert.equal(run('complete').signal,'green')
  assert.equal(state.recent.length,6)
})
test('48-hour boundary, missed runs and a renewed outage during recovery', () => {
  let state = startHealth(start)
  assert.equal(check(state,start+48*hour).signal,'waiting')
  assert.equal(check(state,start+48*hour+1).signal,'red')
  state = recordRound(state,{state:'complete',at:start+49*hour})
  assert.equal(state.recovery,1)
  state = recordRound(state,{state:'complete',at:start+50*hour})
  state = recordRound(state,{state:'complete',at:start+99*hour})
  assert.equal(state.recovery,1)
  assert.equal(check(state,start+99*hour).signal,'red')
  assert.equal(laneView('balance',false,state,start+170*hour).signal,'off')
  // Daily successes keep a recovering yellow lane from escalating solely due to the age of its first failure.
  state = recordRound(startHealth(start),{state:'failed',at:start})
  for (let n=1;n<=5;n++) {
    state = recordRound(state,{state:'complete',at:start+n*24*hour})
    assert.equal(check(state,start+n*24*hour).signal,n===5?'green':'yellow')
  }
})
test('card history counts one terminal per job, preserves the previous job and isolates recent activity', () => {
  const event = {jobId:'closed',state:'failed',at:start}
  const old = cardHealth({jobId:'closed',jobState:'failed',jobLeaseUntil:start+180000,aplusRunHistory:[event,event,{...event,state:'running'}]})
  assert.equal(old.failures,1)
  const recent = cardHealth({statementHealth:old,jobId:'manual',jobSource:'recent',jobState:'complete',jobFinishedAt:start+hour})
  assert.deepEqual(recent,old)
  const next = cardHealth({statementHealth:old,jobId:'two',jobState:'complete',jobFinishedAt:start+hour})
  assert.equal(next.recovery,1)
  const enabledSince = start+3*hour
  assert.equal(check(cardHealth({autoSync:{enabledSince},statementHealth:old,aplusRunHistory:[event]}),enabledSince).signal,'waiting')
  assert.equal(accountSignal([check(next,start+hour),laneView('balance',true,startHealth(start),start+50*hour)]),'red')
})

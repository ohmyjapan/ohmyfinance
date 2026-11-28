import test from 'node:test'
import assert from 'node:assert/strict'
import { readAplusRecovery, ownerAplusHistory, readLegacyAplusStage, describeAplusStage, currentAplusFileReport } from '../shared/aplus-run-status.ts'

test('legacy file totals stay separate from receipt and human-attendance evidence', () => {
  const event = readLegacyAplusStage('complete', '確定明細 0件・未請求 1件を保存')
  assert.deepEqual([event.statementFiles, event.pendingFiles], [0, 1])
  assert.equal(event.month, undefined)
  assert.equal(describeAplusStage({...event, scheduledDay:'2026-11-28'}), '2026-11-28 定時取得 · 取得処理 · PCからの保存報告：確定明細 0件・未請求 1件 · 未提供月：不明（記録なし）')
  assert.match(describeAplusStage({attempt:'legacy-terminal',stage:'complete',outcome:'succeeded'}), /件数の記録なし/)
  assert.match(describeAplusStage(readLegacyAplusStage('verification_required', 'fixture')), /確認操作を求めました/)
})

test('only bounded legacy summary shapes become file totals', () => {
  for (const text of ['確定明細 9999999件・未請求 1件を保存','確定明細 1件・未請求 0件を保存\n']) assert.equal(readLegacyAplusStage('complete',text), null)
  const partial = readLegacyAplusStage('complete','確定明細 1件・未請求 0件を保存（未提供: 2026-11, 2026-12）')
  assert.equal(partial.statementFiles,1)
  assert.equal(partial.month,undefined)
  assert.deepEqual(partial.unavailableMonths,['2026-12','2026-11'])
  assert.equal(partial.outcome,'unavailable')
})

test('installed sign-in and statement code prompts retain distinct safe stages', () => {
  const signIn = readLegacyAplusStage('verification_required', 'My APLUSにChromeでサインインしてください')
  const code = readLegacyAplusStage('verification_required', 'My APLUSの認証コードをChromeで入力してください')
  assert.equal(signIn.stage, 'sign_in')
  assert.equal(code.stage, 'local_download')
  assert.match(describeAplusStage(code), /認証コードの入力/)
})

test('only an explicit empty list confirms zero months reported unavailable', () => {
  const prefix = '確定明細 0件・未請求 0件を保存'
  const unknown = ['すべての確定明細を取得済み',prefix,...[
    '', '2026-00','2026-12, x','2026-12,2026-11','2026-12\n','2026-12）（未提供: $set',
    new Array(1201).fill('2026-12').join(', ')
  ].map(x => prefix + '（未提供: '+x+'）'), prefix+'（未提供: 2026-11']
  for (const text of unknown) {
    const event = readLegacyAplusStage('complete',text)
    assert.equal(event.statementFiles,0)
    assert(!Object.hasOwn(event,'unavailableMonths'))
    assert.match(describeAplusStage(event),/不明/)
  }
  const empty = readLegacyAplusStage('complete',prefix,true)
  assert.deepEqual(empty.unavailableMonths,[])
  assert.equal(readLegacyAplusStage('complete','すべての確定明細を取得済み',true).unavailableMonths,undefined)
  assert.equal(readLegacyAplusStage('complete',prefix+'（未提供: invalid）',true).unavailableMonths,undefined)
  assert.match(describeAplusStage(empty),/報告した月：0件/)
  const event = readLegacyAplusStage('complete',prefix+'（未提供: 2026-11, 2026-12, 2026-11）')
  assert.deepEqual(event.unavailableMonths,['2026-12','2026-11'])
  assert.match(describeAplusStage(event),/確定明細が未取得：2026-12、2026-11/)
})

test('a stale, active, or different-provider job cannot reuse a previous file report', () => {
  const event = {...readLegacyAplusStage('complete','確定明細 0件・未請求 1件を保存（未提供: 2026-11）'),state:'complete',jobId:'a',at:'now'}
  const current = {provider:'aplus',jobState:'complete',jobId:'a',aplusRunHistory:[event]}
  assert.equal(currentAplusFileReport(current),event)
  for (const overrides of [{jobId:'b'},{jobState:'queued'},{provider:'amex'}, {aplusRunHistory:[]}]) {
    assert.equal(currentAplusFileReport({...current,...overrides}),undefined)
  }
})

test('bounded recovery summaries retain conflict, collection failures and per-file counts in current and historical views',()=>{
  const input={registered:1,reconciled:2,pendingReconciled:0,pendingFiles:1,statementFiles:0,unrestoredMonths:['2026-10'],conflictMonths:['2026-11'],collectionFailed:true};
  const event={...readAplusRecovery('failed',input),state:'failed',jobId:'current',at:'now'};
  assert.equal(currentAplusFileReport({provider:'aplus',jobId:'current',jobState:'failed',aplusRunHistory:[event]}),event);
  assert.deepEqual(ownerAplusHistory([event],{jobId:'later',jobState:'running'}),[event]);
  for(const text of ['異なる原本がある月：2026-11','再登録できない月：2026-10','未請求 1件','今回の明細取得でエラー','未提供月：不明'])assert(describeAplusStage(event).includes(text));
  for(const change of [{reconciled:-1},{registered:1000000},{conflictMonths:['$fixture']},{unavailableMonths:null},{unrestoredMonths:Array(1201).fill('2026-01')},{collectionFailed:'yes'}]){
    assert.equal(readAplusRecovery('failed',{...input,...change}),null);
  }
  assert.equal(readAplusRecovery('complete',input),null);
});

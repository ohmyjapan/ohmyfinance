const stages = {
  reconcile: '保存済み明細の照合',
  sign_in: 'サインイン',
  form_selection: '請求月と形式の確認',
  submit: 'ダウンロード要求',
  local_download: 'PCへの保存',
  validation: '明細の検証',
  upload: 'OMFへの送信',
  acknowledgment: '受領確認',
  provisional: '未請求明細の取得',
  complete: '取得処理',
}

const outcomes = {
  started: '開始',
  succeeded: '完了',
  failed: '失敗',
  entry_connection_failed: 'My APLUSの開始ページとの通信が中断しました。ログイン情報は送信していません。次の取得結果を確認してください',
  ambiguous: '対象を特定できません',
  denied: 'アクセスが拒否されました',
  operator_needed: '操作が必要です。PCのダウンローダーで案内を確認してください',
  missing_receipt: '受領記録がありません',
  uncertain: '受領を確認できません。保存済みの明細を確認し、必要ならOMFに取り込んでください',
  invalid_credentials: 'My APLUSがログイン情報を拒否しました。PCでログイン情報を保存し直してください',
  login_disabled: 'My APLUSのログインIDが利用停止中です。利用再開後にPCでログイン情報を保存し直してください',
  login_unconfirmed: '保存したログイン情報を確認できません。PCで情報を保存し直すか、立ち会い取得で保存済みの情報を使ってログインしてください。手入力だけでは自動取得は再開しません',
  file_refused: '明細を読み取れません。対象月の正しい原本を確認してOMFに取り込んでください',
  original_missing: 'PCに原本がありません。My APLUSから対象月の確定明細を取得し、OMFに取り込んでください',
  original_damaged: 'PCの原本を検証できません。対象月の確定明細を再取得し、OMFに取り込んでください',
  period_conflict: '同じ原本が別の期間で登録されています。OMFの取込履歴を確認し、対象月の正しい原本を取り込んでください',
  notice_refused: '請求メールの内容を登録できません。元のメールとOMFの請求予定を確認してください',
  mail_report_refused: '請求メールの取得結果を登録できません。PCの取得履歴を確認してください',
  pending_refused: '未請求明細の記録を受け付けられませんでした。PCの取得履歴を確認してください',
  unavailable: '確定明細が未取得です。対象月の受領記録を確認してください',
}

export interface AplusStage {
  attempt: string
  stage: keyof typeof stages
  outcome: keyof typeof outcomes
  month?: string
  scheduledDay?: string
  statementFiles?: number
  pendingFiles?: number
  unavailableMonths?: string[]
  recovery?: { registered:number, reconciled:number, pendingReconciled:number, conflictMonths:string[], unrestoredMonths:string[], collectionFailed:boolean }
  displayState?: 'interrupted' | 'stalled'
}

export interface AplusEvent extends AplusStage {
  jobId: string
  at: string
  state?: string
}

export function readAplusStage(message: string): AplusStage | null {
  const match = /^APLUS ([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}) ([a-z_]+) ([a-z_]+)(?: (20\d{2}-(?:0[1-9]|1[0-2])))?$/.exec(message)
  if (!match || match[0] !== message || !Object.hasOwn(stages, match[2]) || !Object.hasOwn(outcomes, match[3])) return null
  return { attempt: match[1], stage: match[2] as AplusStage['stage'], outcome: match[3] as AplusStage['outcome'], ...(match[4] ? { month: match[4] } : {}) }
}

export function readLegacyAplusStage(state: string, message: string, noUnavailableMonths = false): AplusStage | null {
  if (message.startsWith('APLUS ')) return null
  const base = { attempt: 'legacy-terminal', stage: 'complete' as const }
  if (state === 'verification_required') {
    const stage = message === 'My APLUSにChromeでサインインしてください' ? 'sign_in'
      : message === 'My APLUSの認証コードをChromeで入力してください' ? 'local_download' : base.stage
    return { ...base, stage, outcome: 'operator_needed' }
  }
  if (state === 'failed') return { ...base, outcome: 'failed' }
  if (state !== 'complete') return null
  if (message === 'すべての確定明細を取得済み') return { ...base, outcome: 'succeeded', statementFiles: 0, pendingFiles: 0 }
  const match = /^確定明細 (\d{1,6})件・未請求 (\d{1,6})件を保存/u.exec(message)
  if (!match) return null
  const counts = { ...base, outcome: 'succeeded' as const, statementFiles: Number(match[1]), pendingFiles: Number(match[2]) }
  const offset = match[0].length, prefix = '（未提供: '
  if (message.length === offset) return noUnavailableMonths === true ? { ...counts, unavailableMonths: [] } : counts
  if (!message.startsWith(prefix,offset)) return null
  // The collector accepts 2000-01 through 2099-12 and visits each month once.
  const start = offset + prefix.length
  if (!message.endsWith('）') || message.length - start - 1 > 1200 * 9 - 2) return counts
  const suffix = message.slice(start,-1)
  const months = suffix.split(', ')
  if (!months.every(month => month.length === 7 && /^20\d{2}-(?:0[1-9]|1[0-2])$/.test(month))) return counts
  return { ...counts, outcome: 'unavailable', unavailableMonths: [...new Set(months)].sort().reverse() }
}

// Decode a terminal receipt summary from a PC. Only counts, valid months and a
// boolean reason can enter persistent history; arbitrary provider text cannot.
export function readAplusRecovery(state:string, input:any): AplusStage | null {
  if (!input || !['complete','failed'].includes(state)) return null
  const count=(n:unknown) => typeof n==='number' && Number.isSafeInteger(n) && n>=0 && n<=999999
  const months=(list:unknown): list is string[] => Array.isArray(list) && list.length<=1200 &&
    list.every(m=>typeof m==='string' && m.length===7 && /^20\d{2}-(?:0[1-9]|1[0-2])$/.test(m))
  const {statementFiles,pendingFiles,registered,reconciled,pendingReconciled,conflictMonths,unrestoredMonths,collectionFailed,unavailableMonths,failedMonth}=input
  if (![statementFiles,pendingFiles,registered,reconciled,pendingReconciled].every(count) || !months(conflictMonths) || !months(unrestoredMonths) ||
      typeof collectionFailed!=='boolean' || (failedMonth!==undefined && (!collectionFailed || !months([failedMonth]))) || (unavailableMonths!==undefined && !months(unavailableMonths))) return null
  if ((collectionFailed || !!conflictMonths.length || !!unrestoredMonths.length)!==(state==='failed')) return null
  const unique=(values:string[])=>[...new Set(values)].sort().reverse()
  return {attempt:'legacy-terminal', stage:'complete', outcome:state==='failed'?'failed':unavailableMonths?.length?'unavailable':'succeeded',
    statementFiles,pendingFiles,...(failedMonth ? {month:failedMonth} : {}),...(unavailableMonths!==undefined?{unavailableMonths:unique(unavailableMonths)}:{}),
    recovery:{registered,reconciled,pendingReconciled,conflictMonths:unique(conflictMonths),unrestoredMonths:unique(unrestoredMonths),collectionFailed}}
}

export function describeAplusStage(event: AplusStage) {
  const schedule = event.scheduledDay ? event.scheduledDay + ' 定時取得 · ' : ''
  let detail = outcomes[event.outcome]
  if (event.attempt === 'legacy-terminal') {
    if (event.outcome === 'operator_needed') detail = event.stage === 'local_download' ? 'PCで認証コードの入力を求めました' : 'PCで確認操作を求めました'
    if (event.outcome === 'succeeded' || event.outcome === 'unavailable' || event.recovery) {
      detail = event.statementFiles === undefined || event.pendingFiles === undefined
        ? '完了（取得件数の記録なし）'
        : 'PCからの保存報告：確定明細 ' + event.statementFiles + '件・未請求 ' + event.pendingFiles + '件'
      if (event.unavailableMonths?.length) detail += ' · 確定明細が未取得：' + event.unavailableMonths.join('、')
      else detail += event.unavailableMonths ? ' · PCが未提供と報告した月：0件' : ' · 未提供月：不明（記録なし）'
    }
  }
  if(event.recovery){
    const r=event.recovery
    detail+=` · 原本の再登録 ${r.registered}件・確定の受領照合 ${r.reconciled}件・未請求の受領照合 ${r.pendingReconciled}件`
    if(r.collectionFailed)detail+=' · 今回の明細取得でエラー'
    if(r.conflictMonths.length)detail+=' · 異なる原本がある月：'+r.conflictMonths.join('、')
    if(r.unrestoredMonths.length)detail+=' · 再登録できない月：'+r.unrestoredMonths.join('、')
    if(r.conflictMonths.length || r.unrestoredMonths.length)detail+=' · 対象月の原本と受領記録を確認してください'
  }
  const step = schedule + (event.month ? event.month + ' · ' : '') + stages[event.stage] + ' · ' + detail
  if (event.displayState === 'interrupted') return step + ' の後に中断しました'
  if (event.displayState === 'stalled') return step + ' · PCからの応答を待っています'
  return step
}

// A newer queued/manual job can coexist with the preceding job's history.
export function currentAplusFileReport(account: {provider?:string, jobId?:string, jobState?:string, aplusRunHistory?:AplusEvent[]}) {
  const event = account.aplusRunHistory?.[0]
  return account.provider === 'aplus' && event?.jobId === account.jobId && event?.state === account.jobState &&
    (account.jobState === 'complete' || (account.jobState === 'failed' && !!event?.recovery)) && !!event && event.attempt === 'legacy-terminal' ? event : undefined
}

// The journal is newest first. Use the first observed event of each attempt to
// establish succession even if a heartbeat from an older attempt arrived late.
export function ownerAplusHistory(events: AplusEvent[], job: {jobId?: string | null, jobState?: string | null, jobLeaseUntil?: Date | string | null}, now = Date.now()) {
  const latestStarted = new Map<string,string>(), seen = new Set<string>()
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i], key = e.jobId + '/' + e.attempt
    if (!seen.has(key)) { seen.add(key); latestStarted.set(e.jobId,e.attempt) }
  }
  seen.clear()
  return events.map(e => {
    const key = e.jobId + '/' + e.attempt
    if (seen.has(key)) return e
    seen.add(key)
    if (e.state === 'complete' || e.state === 'failed' || (e.stage === 'complete' && e.outcome === 'succeeded')) return e
    const superseded = latestStarted.get(e.jobId) !== e.attempt
    if (!e.state && !['started','succeeded'].includes(e.outcome) && !superseded) return e
    if (superseded || job.jobId !== e.jobId || !['running','verification_required'].includes(job.jobState || '')) return {...e,displayState:'interrupted' as const}
    if (job.jobLeaseUntil && new Date(job.jobLeaseUntil).getTime() <= now) return {...e,displayState:'stalled' as const}
    return e
  })
}

// The server returns the newest event first. A reclaim can start another attempt for the same job.
export function aplusAttempts(events: AplusEvent[]) {
  const groups = new Map<string, AplusEvent[]>()
  for (const event of events) {
    const key = event.jobId + '/' + event.attempt
    const group = groups.get(key)
    if (group) group.push(event)
    else groups.set(key, [event])
  }
  return Array.from(groups.values())
}

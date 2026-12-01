import { createHmac, timingSafeEqual } from 'node:crypto'
import type { AlertLane } from './healthAlertTimeline'

export interface SlackConfig { team: string; app: string; origin: string; token: string; secret: string }
export function healthSlackAppConfig() {
  const { OMF_HEALTH_SLACK_APP: app, OMF_HEALTH_PUBLIC_ORIGIN: origin, OMF_HEALTH_SLACK_SIGNING_SECRET: secret } = process.env
  if (process.env.OMF_HEALTH_SLACK_ENABLED !== '1' || !app || !secret || !origin) return null
  try {
    const url = new URL(origin)
    if (url.origin !== origin || url.protocol !== 'https:') return null
  } catch { return null }
  return { app, origin, secret }
}
export function healthSlackConfig(): SlackConfig | null {
  const app = healthSlackAppConfig()
  const {OMF_HEALTH_SLACK_TEAM:team,OMF_HEALTH_SLACK_BOT_TOKEN:token} = process.env
  return app && team && token ? {...app,team,token} : null
}

export function signedSlackRequest(body: string, stamp: string, signature: string, secret: string, now = Date.now()) {
  if (!/^\d{10}$/.test(stamp) || Math.abs(now/1000 - Number(stamp)) > 300 || !/^v0=[0-9a-f]{64}$/.test(signature)) return false
  const expected = 'v0=' + createHmac('sha256', secret).update('v0:'+stamp+':'+body).digest('hex')
  return timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
}

export class SlackFailure extends Error {
  constructor(public kind: 'delayed' | 'reconnect' | 'uncertain', public seconds = 60) { super(kind) }
}
const accessErrors = new Set(['invalid_auth','account_inactive','token_revoked','token_expired','not_authed','missing_scope',
  'channel_not_found','not_in_channel','is_archived','no_permission','access_denied','not_allowed_token_type'])
const refusedPosts = new Set(['posting_to_channel_denied','ekm_access_denied','rate_limited','ratelimited','message_limit_exceeded',
  'invalid_arguments','invalid_blocks','invalid_blocks_format','no_text','msg_blocks_too_long','thread_not_found','cannot_reply_to_message'])
const slackTs = /^\d{10,}\.\d{6}$/

// Notice IDs are already SHA-256 digests. Reuse their first 122 bits as a stable
// UUID for every post attempt, in addition to the block marker used by older notices.
export function slackPostId(id: string) {
  return [id.slice(0,8),id.slice(8,12),'8'+id.slice(13,16),((parseInt(id[16],16)&3)|8).toString(16)+id.slice(17,20),id.slice(20,32)].join('-')
}
export class HealthSlack {
  private limitedUntil = new Map<string,number>()
  constructor(readonly config: SlackConfig, private request: typeof fetch = fetch, private clock = Date.now) {}
  async call(method: string, fields: Record<string,unknown>, read = false) {
    const remaining = (this.limitedUntil.get(method) || 0) - this.clock()
    if (remaining > 0) throw new SlackFailure('delayed',Math.ceil(remaining/1000))
    const url = new URL('https://slack.com/api/'+method)
    if (read) for (const [key,val] of Object.entries(fields)) url.searchParams.set(key,String(val))
    const response = await this.request(url, { method: read ? 'GET' : 'POST', redirect:'error', signal:AbortSignal.timeout(9000),
      headers:{ Authorization:'Bearer '+this.config.token,'Content-Type':'application/json; charset=utf-8' }, ...(read ? {} : {body:JSON.stringify(fields)}) })
    if (response.status === 429) {
      const seconds = Math.max(1,Number(response.headers.get('retry-after')) || 60)
      this.limitedUntil.set(method,this.clock()+seconds*1000)
      throw new SlackFailure('delayed',seconds)
    }
    if (response.status >= 500) throw new SlackFailure('uncertain')
    const result = await response.json() as any
    if (!response.ok || result?.ok !== true) {
      if (result?.ok === false && accessErrors.has(result.error)) throw new SlackFailure('reconnect')
      if (result?.ok === false && method === 'chat.postMessage' &&
          (refusedPosts.has(result.error) || /^restricted_action(?:_|$)/.test(result.error))) throw new SlackFailure('delayed')
      // Slack documents that internal_error and fatal_error may follow partial success.
      throw new SlackFailure('uncertain')
    }
    return result
  }
  async verify(channel: string, user: string) {
    const auth = await this.call('auth.test', {}, true)
    const info = await this.call('conversations.info', {channel}, true)
    const target = info.channel
    if (auth.team_id !== this.config.team || !auth.user_id || target?.id !== channel) throw new SlackFailure('reconnect')
    const verified = {bot:auth.user_id as string,botId:typeof auth.bot_id === 'string' ? auth.bot_id : undefined,
      name:typeof target.name === 'string' ? target.name : undefined}
    if (channel.startsWith('D')) {
      if (!target.is_im || target.user !== user) throw new SlackFailure('reconnect')
    } else {
      if (!(target.is_channel || target.is_group) || target.is_im || target.is_mpim || target.is_archived ||
          target.is_ext_shared || target.is_pending_ext_shared || target.is_member === false) throw new SlackFailure('reconnect')
      if (target.is_member !== true) {
        let cursor = ''
        do {
          const page = await this.call('conversations.members',{channel,limit:'200',...(cursor ? {cursor} : {})},true)
          if (page.members?.includes(auth.user_id)) return verified
          cursor = page.response_metadata?.next_cursor || ''
        } while (cursor)
        throw new SlackFailure('reconnect')
      }
    }
    return verified
  }
  async reconcile(channel: string, bot: string, id: string, rootTs: string, after: Date, botId?: string) {
    let cursor = ''
    const cursors = new Set<string>()
    const replies = new Set<string>()
    let parentSeen = false, replyCount = 0, limited = false
    do {
      const result = await this.call(rootTs ? 'conversations.replies' : 'conversations.history', {
        channel, limit:'100', ...(rootTs ? {ts:rootTs} : {oldest:String(Math.max(0,+after/1000-60))}), ...(cursor ? {cursor} : {}),
      },true)
      if (!Array.isArray(result.messages)) throw new SlackFailure('uncertain')
      for (const m of result.messages) {
        if (!slackTs.test(m?.ts)) throw new SlackFailure('uncertain')
        if (rootTs && m.ts === rootTs) {
          parentSeen = true
          replyCount = Math.max(replyCount,m.reply_count ?? 0)
        } else if (rootTs && m.thread_ts === rootTs) replies.add(m.ts)
        else if (rootTs) throw new SlackFailure('uncertain')
        const sameThread = rootTs ? m.thread_ts === rootTs && m.ts !== rootTs : !m.thread_ts || m.thread_ts === m.ts
        if (sameThread && (m.client_msg_id === slackPostId(id) || m.blocks?.some((b:any) => b.block_id === 'omf-health-'+id))) {
          if (m.user === bot || (!m.user && botId && m.bot_id === botId)) return m.ts as string
          if (!m.user && !botId) throw new SlackFailure('uncertain')
        }
      }
      limited ||= !!result.is_limited
      cursor = result.response_metadata?.next_cursor ?? ''
      if (typeof cursor !== 'string' || (result.has_more && !cursor) || cursors.has(cursor)) throw new SlackFailure('uncertain')
      cursors.add(cursor)
    } while (cursor)
    if (limited || (rootTs && (!parentSeen || replies.size < replyCount))) throw new SlackFailure('uncertain')
    return null
  }
}
export function alertText(notice: any, name: string, config: SlackConfig) {
  const titles: Record<string,string> = {yellow:'取得に失敗しました',red:'取得状況が赤になりました',update:'取得状況が変わりました',
    recovery:'取得の復旧を確認しました', stopped:'監視設定が変更されました', ack:'確認済みとして記録しました'}
  const safe = name.replace(/[<>&|\r\n]/g,' ').slice(0,60)
  const url = config.origin+'/#collection-'+notice.kind+'-'+notice.account
  const lines = [safe+' ・ '+titles[notice.event]]
  if (notice.event !== 'ack') for (const lane of notice.lanes as AlertLane[]) {
    const status = {green:'正常',waiting:'初回取得待ち',off:'監視停止',yellow:'注意',red:'要対応'}[lane.signal]
    const reason = lane.stale ? '成功した取得が48時間を超えてありません' : lane.failures ? lane.failures+'回連続で失敗' : ''
    lines.push((lane.kind === 'balance' ? '残高' : '明細')+'　'+status+(reason ? '（'+reason+'）' : '')+
      (lane.lastSuccess ? '　最終成功 '+new Intl.DateTimeFormat('ja-JP',{timeZone:'Asia/Tokyo',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}).format(lane.lastSuccess)+' JST' : ''))
  }
  lines.push('<'+url+'|OMFで取得履歴を見る>')
  if (notice.event === 'red' || notice.event === 'yellow') lines.push('確認したら、このスレッドに「確認済み」と返信してください。')
  return lines.join('\n')
}

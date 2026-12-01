import { createError, defineEventHandler, getHeader } from 'h3'
import { healthSlackAppConfig, healthSlackConfig, signedSlackRequest } from '../../services/healthSlackTransport'
import { handleSlackEvent, pairSlackChannel } from '../../services/healthSlackSubscription'
import { boundedBody } from '../../services/financeDraftService'

export default defineEventHandler(async event => {
  const config = healthSlackAppConfig()
  if (!config) throw createError({statusCode:503})
  const raw = (await boundedBody(event,1024*1024)).toString('utf8')
  if (!signedSlackRequest(raw,getHeader(event,'x-slack-request-timestamp') || '',getHeader(event,'x-slack-signature') || '',config.secret))
    throw createError({statusCode:401})
  if (getHeader(event,'content-type')?.split(';')[0].trim() === 'application/x-www-form-urlencoded') {
    const legacy = healthSlackConfig()
    const paired = legacy ? await pairSlackChannel(new URLSearchParams(raw),legacy) : false
    return { response_type:'ephemeral', text:paired ? 'OMFに戻り、通知先チャンネルを確認してください。' : 'OMFの「Slack通知」から「Slackを接続」を選び、通知先チャンネルを設定してください。' }
  }
  const payload = JSON.parse(raw)
  if (payload.type === 'url_verification') return {challenge:payload.challenge}
  if (typeof payload.team_id === 'string') await handleSlackEvent(payload,{app:config.app,team:payload.team_id})
  return {ok:true}
})

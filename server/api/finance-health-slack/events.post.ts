import { createError, defineEventHandler, getHeader } from 'h3'
import { healthSlackConfig, signedSlackRequest } from '../../services/healthSlackTransport'
import { handleSlackEvent, pairSlackChannel } from '../../services/healthSlackSubscription'
import { boundedBody } from '../../services/financeDraftService'

export default defineEventHandler(async event => {
  const config = healthSlackConfig()
  if (!config) throw createError({statusCode:503})
  const raw = (await boundedBody(event,1024*1024)).toString('utf8')
  if (!signedSlackRequest(raw,getHeader(event,'x-slack-request-timestamp') || '',getHeader(event,'x-slack-signature') || '',config.secret))
    throw createError({statusCode:401})
  if (getHeader(event,'content-type')?.split(';')[0].trim() === 'application/x-www-form-urlencoded') {
    const paired = await pairSlackChannel(new URLSearchParams(raw),config)
    return { response_type:'ephemeral', text:paired ? 'OMFに戻り、通知先チャンネルを確認してください。' : 'OMFで新しい接続コードを取得し、通知先チャンネルで実行してください。' }
  }
  const payload = JSON.parse(raw)
  if (payload.type === 'url_verification') return {challenge:payload.challenge}
  await handleSlackEvent(payload,config)
  return {ok:true}
})

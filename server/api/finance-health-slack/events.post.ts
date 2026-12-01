import { createError, defineEventHandler, getHeader } from 'h3'
import { healthSlackConfig, signedSlackRequest } from '../../services/healthSlackTransport'
import { handleSlackEvent } from '../../services/healthSlackSubscription'
import { boundedBody } from '../../services/financeDraftService'

export default defineEventHandler(async event => {
  const config = healthSlackConfig()
  if (!config) throw createError({statusCode:503})
  const raw = (await boundedBody(event,1024*1024)).toString('utf8')
  if (!signedSlackRequest(raw,getHeader(event,'x-slack-request-timestamp') || '',getHeader(event,'x-slack-signature') || '',config.secret))
    throw createError({statusCode:401})
  const payload = JSON.parse(raw)
  if (payload.type === 'url_verification') return {challenge:payload.challenge}
  await handleSlackEvent(payload,config)
  return {ok:true}
})

import { createError, defineEventHandler, deleteCookie, getCookie, getQuery, sendRedirect, setHeader } from 'h3'
import { ensureConnection } from '../../config/database'
import { finishSlackOAuth, slackBrowserCookie, SlackConnectFailure } from '../../services/healthSlackOAuth'

export default defineEventHandler(async event => {
  setHeader(event,'Cache-Control','no-store')
  setHeader(event,'Referrer-Policy','no-referrer')
  const query = getQuery(event), browser = getCookie(event,slackBrowserCookie) || ''
  if (query.error) return sendRedirect(event,query.error === 'access_denied' ? '/?slack=cancelled#collection-slack-settings' : '/?slack=denied#collection-slack-settings',303)
  if (typeof query.state !== 'string' || typeof query.code !== 'string')
    throw createError({statusCode:400,statusMessage:'Restart Slack connection'})
  try {
    await ensureConnection()
    await finishSlackOAuth(query.state,query.code,browser)
    deleteCookie(event,slackBrowserCookie,{httpOnly:true,secure:true,sameSite:'lax',path:'/'})
    return sendRedirect(event,'/?slack=confirm#collection-slack-settings',303)
  } catch (error) {
    const outcome = error instanceof SlackConnectFailure ? error.outcome : 'failed'
    return sendRedirect(event,'/?slack='+outcome+'#collection-slack-settings',303)
  }
})

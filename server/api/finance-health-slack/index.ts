import { defineEventHandler, readBody, setHeader, setCookie, getHeader, getRequestURL, createError } from 'h3'
import { randomBytes } from 'node:crypto'
import { financeUser } from '../../services/financeService'
import { subscriptionStatus, changeSubscription } from '../../services/healthSlackSubscription'
import { startSlackOAuth, slackBrowserCookie, slackOAuthConfig } from '../../services/healthSlackOAuth'

export default defineEventHandler(async event => {
  const owner = await financeUser(event)
  setHeader(event,'Cache-Control','no-store')
  if (event.method === 'GET') return subscriptionStatus(owner)
  if (event.method !== 'POST') throw createError({statusCode:405})
  const body = await readBody(event)
  if (body?.action === 'start') {
    const config = slackOAuthConfig()
    if (config && (getHeader(event,'origin') || getRequestURL(event).origin) !== config.origin)
      return {canonicalUrl:config.origin+'/#collection-slack-settings'}
    const browser = randomBytes(32).toString('hex')
    const result = await startSlackOAuth(owner,browser)
    setCookie(event,slackBrowserCookie,browser,{httpOnly:true,secure:true,sameSite:'lax',path:'/',maxAge:600})
    return result
  }
  return changeSubscription(owner,body?.action,body?.shareNames === true,{channel:body?.channel,user:body?.user})
})

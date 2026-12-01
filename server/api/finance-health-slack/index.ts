import { defineEventHandler, readBody, setHeader, createError } from 'h3'
import { financeUser } from '../../services/financeService'
import { subscriptionStatus, changeSubscription } from '../../services/healthSlackSubscription'

export default defineEventHandler(async event => {
  const owner = await financeUser(event)
  setHeader(event,'Cache-Control','no-store')
  if (event.method === 'GET') return subscriptionStatus(owner)
  if (event.method !== 'POST') throw createError({statusCode:405})
  const body = await readBody(event)
  return changeSubscription(owner,body?.action,body?.shareNames === true,{channel:body?.channel,user:body?.user})
})

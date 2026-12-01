import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createError } from 'h3'
import { HealthSlackConnect } from '../models/HealthSlackConnect'
import { HealthSubscription } from '../models/FinanceHealthAlert'
import { healthSlackAppConfig, healthSlackConfig, type SlackConfig } from './healthSlackTransport'

export const slackScopes = ['incoming-webhook','chat:write','channels:read','groups:read','channels:history','groups:history']
const lifetime = 10 * 60_000
let rejectedSetup = ''
const operatorErrors = new Set(['bad_client_secret','invalid_client_id','invalid_client','client_id_required','invalid_redirect_uri','bad_redirect_uri','redirect_uri_mismatch'])
export class SlackConnectFailure extends Error {
  constructor(public outcome:'operator'|'channel'|'failed',reason:string) { super(reason) }
}
export const slackBrowserCookie = '__Host-omf-slack-connect'
const hash = (value:string) => createHash('sha256').update(value).digest('hex')
const aad = (owner:unknown,team:string,app:string) => Buffer.from(JSON.stringify(['omf-health-slack',1,String(owner),team,app]))

export function slackOAuthConfig() {
  const app = healthSlackAppConfig()
  const clientId = process.env.OMF_HEALTH_SLACK_CLIENT_ID
  const clientSecret = process.env.OMF_HEALTH_SLACK_CLIENT_SECRET
  const key = Buffer.from(process.env.OMF_HEALTH_SLACK_TOKEN_KEY || '', 'base64')
  const eventsUrl = process.env.OMF_HEALTH_SLACK_EVENTS_URL
  if (!app || !clientId || !clientSecret || key.length !== 32 || !eventsUrl) return null
  try {
    const url = new URL(eventsUrl)
    if (url.protocol !== 'https:' || url.pathname !== '/api/finance-health-slack/events' || url.username || url.password || url.search || url.hash) return null
  } catch { return null }
  return {...app,clientId,clientSecret,key,eventsUrl,redirectUri:app.origin+'/api/finance-health-slack/oauth'}
}

// This receipt is written by the operator after exporting Slack's actual app settings.
// Bot credentials alone cannot establish that the customer authorization flow is ready.
export function slackSetupReady() {
  const cfg = slackOAuthConfig()
  if (!cfg || !process.env.OMF_HEALTH_SLACK_SETUP_FILE) return false
  try {
    const receipt = JSON.parse(readFileSync(process.env.OMF_HEALTH_SLACK_SETUP_FILE,'utf8'))
    const manifest = receipt.manifest
    const fingerprint = hash(JSON.stringify([cfg.app,cfg.clientId,cfg.clientSecret,receipt.verifiedAt]))
    if (rejectedSetup === fingerprint) return false
    return !!(receipt.app_id === cfg.app && typeof receipt.verifiedAt === 'string' &&
      Number.isFinite(Date.parse(receipt.verifiedAt)) &&
      receipt.browserOrigin === cfg.origin &&
      manifest?.oauth_config?.redirect_urls?.includes(cfg.redirectUri) &&
      slackScopes.every(scope => manifest.oauth_config.scopes.bot?.includes(scope)) &&
      manifest.settings?.event_subscriptions?.request_url === cfg.eventsUrl &&
      ['message.channels','message.groups'].every(event => manifest.settings.event_subscriptions.bot_events?.includes(event)) &&
      (receipt.distribution?.mode === 'multi-workspace' || (receipt.distribution?.mode === 'workspace' && /^T[A-Z0-9]+$/.test(receipt.distribution.team || ''))) &&
      !manifest.settings.token_rotation_enabled && !manifest.settings.socket_mode_enabled)
  } catch { return false }
}

function seal(token:string,owner:unknown,team:string) {
  const cfg = slackOAuthConfig()!
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm',cfg.key,iv)
  cipher.setAAD(aad(owner,team,cfg.app))
  const data = Buffer.concat([cipher.update(token,'utf8'),cipher.final()])
  return {iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),data:data.toString('base64')}
}

export function subscriptionSlackConfig(sub:any): SlackConfig | null {
  if (sub.sealedSlackToken) {
    const cfg = healthSlackAppConfig()
    const key = Buffer.from(process.env.OMF_HEALTH_SLACK_TOKEN_KEY || '', 'base64')
    if (!cfg || key.length !== 32) return null
    const sealed = sub.sealedSlackToken
    const decipher = createDecipheriv('aes-256-gcm',key,Buffer.from(sealed.iv,'base64'),{authTagLength:16})
    decipher.setAAD(aad(sub.owner,sub.team,cfg.app))
    decipher.setAuthTag(Buffer.from(sealed.tag,'base64'))
    const token = Buffer.concat([decipher.update(Buffer.from(sealed.data,'base64')),decipher.final()]).toString('utf8')
    return {team:sub.team,app:cfg.app,origin:cfg.origin,secret:cfg.secret,token}
  }
  const legacy = healthSlackConfig()
  return legacy?.team === sub.team ? legacy : null
}

export async function startSlackOAuth(owner:string,browser:string) {
  const cfg = slackOAuthConfig()
  if (!cfg || !slackSetupReady()) throw createError({statusCode:503,statusMessage:'Slack setup is being completed'})
  const state = randomBytes(32).toString('hex'), id = hash(state)
  const expiresAt = new Date(Date.now()+lifetime)
  await HealthSlackConnect.create({_id:id,owner,browser:hash(browser),expiresAt})
  await HealthSubscription.updateOne({owner},{$set:{pendingInstallation:id,pendingUntil:expiresAt},
    $unset:{pendingHash:1,pendingTeam:1,pendingUser:1,pendingChannel:1,pendingChannelName:1}},{upsert:true})
  const url = new URL('https://slack.com/oauth/v2/authorize')
  const receipt = JSON.parse(readFileSync(process.env.OMF_HEALTH_SLACK_SETUP_FILE!,'utf8'))
  url.search = new URLSearchParams({client_id:cfg.clientId,scope:slackScopes.join(','),redirect_uri:cfg.redirectUri,state,
    ...(receipt.distribution.mode === 'workspace' ? {team:receipt.distribution.team} : {})}).toString()
  return {url:url.toString()}
}

export async function finishSlackOAuth(state:string,code:string,browser:string,request:typeof fetch=fetch) {
  const cfg = slackOAuthConfig()
  if (!cfg || !slackSetupReady() || !/^[a-f0-9]{64}$/.test(state) || !code || code.length>3000 || !/^[a-f0-9]{64}$/.test(browser))
    throw createError({statusCode:400,statusMessage:'Restart Slack connection'})
  const pending:any = await HealthSlackConnect.findOneAndUpdate({_id:hash(state),browser:hash(browser),usedAt:{$exists:false},
    expiresAt:{$gt:new Date()}},{$set:{usedAt:new Date()}},{new:true}).lean()
  if (!pending || !await HealthSubscription.exists({owner:pending.owner,pendingInstallation:pending._id,pendingUntil:{$gt:new Date()}}))
    throw createError({statusCode:400,statusMessage:'Slack connection has expired'})
  let response:Response, grant:any
  try {
    response = await request('https://slack.com/api/oauth.v2.access',{method:'POST',redirect:'error',signal:AbortSignal.timeout(12000),
      headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:cfg.clientId,
        client_secret:cfg.clientSecret,redirect_uri:cfg.redirectUri,code})})
    grant = await response.json()
  } catch {
    console.error('[Finance] Slack OAuth exchange failed: transport_error')
    throw new SlackConnectFailure('failed','transport_error')
  }
  if (!response.ok || !grant.ok) {
    const reason = /^[a-z_]{1,80}$/.test(grant.error || '') ? grant.error : 'exchange_failed'
    console.error('[Finance] Slack OAuth exchange failed: '+reason)
    const operator = operatorErrors.has(reason)
    if (operator) {
      const receipt = JSON.parse(readFileSync(process.env.OMF_HEALTH_SLACK_SETUP_FILE!,'utf8'))
      rejectedSetup = hash(JSON.stringify([cfg.app,cfg.clientId,cfg.clientSecret,receipt.verifiedAt]))
    }
    throw new SlackConnectFailure(operator?'operator':'failed',reason)
  }
  const scopes = typeof grant.scope === 'string' ? grant.scope.split(',') : []
  const team = grant.team?.id, recipient = grant.authed_user?.id, channel = grant.incoming_webhook?.channel_id
  const receipt = JSON.parse(readFileSync(process.env.OMF_HEALTH_SLACK_SETUP_FILE!,'utf8'))
  if (!/^T[A-Z0-9]+$/.test(team || '') || !/^[CG][A-Z0-9]+$/.test(channel || '') ||
      (receipt.distribution.mode === 'workspace' && team !== receipt.distribution.team))
    throw new SlackConnectFailure('channel','workspace_channel_required')
  if (!response.ok || !grant.ok || grant.app_id !== cfg.app || grant.token_type !== 'bot' ||
      !/^T[A-Z0-9]+$/.test(team || '') || !/^[UW][A-Z0-9]+$/.test(recipient || '') || !/^[CG][A-Z0-9]+$/.test(channel || '') ||
      (receipt.distribution.mode === 'workspace' && team !== receipt.distribution.team) ||
      typeof grant.access_token !== 'string' || !grant.access_token.startsWith('xoxb-') || grant.refresh_token || grant.expires_in ||
      !slackScopes.every(scope=>scopes.includes(scope))) {
    console.error('[Finance] Slack OAuth grant did not match required installation fields')
    throw createError({statusCode:400,statusMessage:'Slack did not provide the required connection'})
  }
  const channelName = typeof grant.incoming_webhook?.channel === 'string' ? grant.incoming_webhook.channel.replace(/^#/,'').slice(0,80) : ''
  const sealedToken = seal(grant.access_token,pending.owner,team)
  await HealthSlackConnect.updateOne({_id:pending._id,owner:pending.owner},{$set:{team,recipient,channel,channelName,sealedToken}})
  const staged = await HealthSubscription.updateOne({owner:pending.owner,pendingInstallation:pending._id,pendingUntil:{$gt:new Date()}},
    {$set:{pendingTeam:team,pendingUser:recipient,pendingChannel:channel,pendingChannelName:channelName}})
  if (!staged.matchedCount) throw createError({statusCode:409,statusMessage:'A newer Slack connection was started'})
}

export async function pendingSlackConfig(owner:string,sub:any) {
  const pending:any = await HealthSlackConnect.findOne({_id:sub.pendingInstallation,owner,team:sub.pendingTeam,
    recipient:sub.pendingUser,channel:sub.pendingChannel,expiresAt:{$gt:new Date()}}).select('+sealedToken').lean()
  if (!pending?.sealedToken) throw createError({statusCode:409,statusMessage:'Slack connection has expired'})
  const config = subscriptionSlackConfig({owner,team:pending.team,sealedSlackToken:pending.sealedToken})
  if (!config) throw createError({statusCode:503,statusMessage:'Slack is unavailable'})
  return {config,sealedToken:pending.sealedToken}
}

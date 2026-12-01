// OMF operator only. Exports and updates the existing Slack app, then saves its verified settings.
// Read the app-management token from the operator environment. Never use a bot delivery token here.
const fs = require('node:fs')
const path = require('node:path')
const { createHmac, randomBytes } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')

const scopes = ['incoming-webhook','chat:write','channels:read','groups:read','channels:history','groups:history']

function mergedManifest(original,redirectUri,eventsUrl) {
  const manifest = structuredClone(original)
  const settings = manifest.settings ||= {}
  const events = settings.event_subscriptions ||= {}
  if (settings.socket_mode_enabled || settings.token_rotation_enabled || (events.request_url && events.request_url !== eventsUrl))
    throw Error('Existing event delivery or token rotation requires operator review')
  events.request_url = eventsUrl
  events.bot_events = [...new Set([...(events.bot_events || []),'message.channels','message.groups'])]
  const oauth = manifest.oauth_config ||= {}
  oauth.redirect_urls = [...new Set([...(oauth.redirect_urls || []),redirectUri])]
  const granted = oauth.scopes ||= {}
  granted.bot = [...new Set([...(granted.bot || []),...scopes])]
  return manifest
}

async function publish(call,app,redirectUri,eventsUrl) {
  const read = async()=> {
    const result = await call('export',{app_id:app})
    if (!result.manifest || typeof result.manifest !== 'object') throw Error('Slack returned no app manifest')
    return result.manifest
  }
  const current = await read(), candidate = mergedManifest(current,redirectUri,eventsUrl)
  if (!isDeepStrictEqual(current,candidate)) {
    const args = {app_id:app,manifest:JSON.stringify(candidate)}
    await call('validate',args)
    if (!isDeepStrictEqual(current,await read())) throw Error('App settings changed during publication')
    await call('update',args)
  }
  const saved = await read()
  if (!isDeepStrictEqual(saved,mergedManifest(saved,redirectUri,eventsUrl))) throw Error('Slack did not retain the requested settings')
  return {app_id:app,verifiedAt:new Date().toISOString(),manifest:saved}
}

async function verifyBrowserOrigin(origin,request=fetch) {
  const response = await request(origin+'/api/finance-health-slack/oauth?error=probe',{redirect:'manual',signal:AbortSignal.timeout(15000)})
  if (response.status !== 303 || response.headers.get('location') !== '/?slack=denied#collection-slack-settings')
    throw Error('The customer callback origin did not pass verification')
}

async function main() {
  const env = process.env, app = env.OMF_HEALTH_SLACK_APP, token = env.OMF_SLACK_APP_CONFIG_TOKEN
  const origin = env.OMF_HEALTH_PUBLIC_ORIGIN, eventsUrl = env.OMF_HEALTH_SLACK_EVENTS_URL
  const file = env.OMF_HEALTH_SLACK_SETUP_FILE, secret = env.OMF_HEALTH_SLACK_SIGNING_SECRET
  if (!token || !app || !origin || !eventsUrl || !file || !secret) throw Error('OMF operator setup credentials or receipt location are unavailable')
  const mode = env.OMF_HEALTH_SLACK_DISTRIBUTION
  if (!['workspace','multi-workspace'].includes(mode) || (mode === 'workspace' && !/^T[A-Z0-9]+$/.test(env.OMF_HEALTH_SLACK_TEAM || '')))
    throw Error('The OMF operator must attest the Slack workspace distribution setting')
  if (new URL(origin).origin !== origin || new URL(origin).protocol !== 'https:' ||
      new URL(eventsUrl).protocol !== 'https:' || new URL(eventsUrl).pathname !== '/api/finance-health-slack/events')
    throw Error('Unexpected OMF URL configuration')
  const challenge = randomBytes(24).toString('hex'), stamp = String(Math.floor(Date.now()/1000))
  const body = JSON.stringify({type:'url_verification',challenge})
  const signature = 'v0='+createHmac('sha256',secret).update('v0:'+stamp+':'+body).digest('hex')
  const probe = await fetch(eventsUrl,{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
    headers:{'Content-Type':'application/json','X-Slack-Request-Timestamp':stamp,'X-Slack-Signature':signature},body})
  if (!probe.ok || (await probe.json()).challenge !== challenge) throw Error('The live signed callback did not pass verification')
  await verifyBrowserOrigin(origin)
  const call = async(method,args)=>{
    const response = await fetch('https://slack.com/api/apps.manifest.'+method,{method:'POST',redirect:'error',
      signal:AbortSignal.timeout(15000),headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(args)})
    const result = await response.json()
    if (!response.ok || !result.ok) {
      const reason = /^[a-z_]+$/.test(result.error || '') ? result.error : 'request_failed'
      throw Error('Slack '+method+' returned '+reason)
    }
    return result
  }
  const receipt = await publish(call,app,origin+'/api/finance-health-slack/oauth',eventsUrl)
  receipt.browserOrigin = origin
  receipt.distribution = mode === 'workspace' ? {mode,team:env.OMF_HEALTH_SLACK_TEAM} : {mode}
  const temp = file+'.'+randomBytes(8).toString('hex')+'.tmp'
  try {
    fs.writeFileSync(temp,JSON.stringify(receipt,null,2),{flag:'wx',mode:0o600})
    fs.renameSync(temp,path.resolve(file))
  } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp) }
  console.log('Slack app configuration was published and verified. Customer workspace approval remains required.')
}

if (require.main === module) main().catch(error=>{
  const message = String(error?.message || '')
  const allowed = /^(OMF operator setup credentials or receipt location are unavailable|Unexpected OMF URL configuration|The OMF operator must attest the Slack workspace distribution setting|The live signed callback did not pass verification|The customer callback origin did not pass verification|Existing event delivery or token rotation requires operator review|App settings changed during publication|Slack did not retain the requested settings|Slack returned no app manifest|Slack (export|validate|update) returned [a-z_]+)$/
  console.error(allowed.test(message) ? message : 'Slack setup request failed before verification. Check operator connectivity.')
  process.exitCode=1
})
module.exports = {mergedManifest,publish,verifyBrowserOrigin}

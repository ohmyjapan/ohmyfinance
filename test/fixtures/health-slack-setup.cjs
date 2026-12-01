const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

// Synthetic operator receipt for isolated tests. No Slack API is called.
module.exports = function configureSlackSetup(app='TFIXTURE', appId='AFIXTURE') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(),'omf-slack-setup-'))
  const receipt = {
    app_id:appId, verifiedAt:new Date().toISOString(),distribution:{mode:'multi-workspace'},browserOrigin:'https://omf.invalid',
    manifest:{
      oauth_config:{redirect_urls:['https://omf.invalid/api/finance-health-slack/oauth'],
        scopes:{bot:['commands','incoming-webhook','chat:write','channels:read','groups:read','channels:history','groups:history']}},
      features:{slash_commands:[{command:'/omf-connect',url:'https://events.omf.invalid/api/finance-health-slack/events'}]},
      settings:{event_subscriptions:{request_url:'https://events.omf.invalid/api/finance-health-slack/events',
        bot_events:['message.channels','message.groups']}}
    }
  }
  const file = path.join(directory,'verified-setup.json')
  fs.writeFileSync(file,JSON.stringify(receipt))
  Object.assign(process.env,{
    OMF_HEALTH_SLACK_ENABLED:'1',OMF_HEALTH_SLACK_TEAM:app,OMF_HEALTH_SLACK_APP:appId,
    OMF_HEALTH_SLACK_BOT_TOKEN:'test',OMF_HEALTH_SLACK_SIGNING_SECRET:'test',OMF_HEALTH_PUBLIC_ORIGIN:'https://omf.invalid',
    OMF_HEALTH_SLACK_CLIENT_ID:'12345.67890',OMF_HEALTH_SLACK_CLIENT_SECRET:'test-client-secret',
    OMF_HEALTH_SLACK_TOKEN_KEY:Buffer.alloc(32,7).toString('base64'),
    OMF_HEALTH_SLACK_EVENTS_URL:'https://events.omf.invalid/api/finance-health-slack/events',OMF_HEALTH_SLACK_SETUP_FILE:file
  })
  return {file,receipt,close:()=>{
    if(path.dirname(path.resolve(directory))!==path.resolve(os.tmpdir()) || !path.basename(directory).startsWith('omf-slack-setup-'))
      throw Error('Unexpected fixture cleanup directory')
    fs.rmSync(directory,{recursive:true,force:true})
  }}
}

// Preloaded only by the isolated browser fixture. No Slack request can leave this process.
const original=globalThis.fetch
globalThis.fetch=async function(input,options) {
  const url=new URL(input instanceof Request?input.url:String(input))
  if (url.hostname!=='slack.com') return original(input,options)
  if (url.pathname==='/api/oauth.v2.access') {
    const code=new URLSearchParams(String(options?.body)).get('code')
    if (code==='bad-operator-credentials') return Response.json({ok:false,error:'bad_client_secret'})
    if (!['fixture-authorization','fixture-dm'].includes(code)) return Response.json({ok:false,error:'invalid_code'})
    return Response.json({ok:true,app_id:'AFIXTURE',team:{id:'TFIXTURE'},authed_user:{id:'UFIXTURE'},
      token_type:'bot',access_token:'xoxb-fixture',scope:'commands,incoming-webhook,chat:write,channels:read,groups:read,channels:history,groups:history',
      incoming_webhook:{channel_id:code==='fixture-dm'?'DFIXTURE':'CFIXTURE',channel:'#omf-fixture'}})
  }
  if (url.pathname==='/api/auth.test') return Response.json({ok:true,team_id:'TFIXTURE',user_id:'UBOT'})
  if (url.pathname==='/api/conversations.info' && url.searchParams.get('channel')==='CFIXTURE')
    return Response.json({ok:true,channel:{id:'CFIXTURE',name:'omf-fixture',is_channel:true,is_member:true}})
  return Response.json({ok:false,error:'not_in_channel'})
}

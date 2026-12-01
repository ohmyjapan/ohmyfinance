const fs = require('node:fs')
const http = require('node:http')
const https = require('node:https')

module.exports = async function localHttpsProxy(upstreamPort) {
  const server = https.createServer({
    key:fs.readFileSync(process.env.OMF_HEALTH_TEST_TLS_KEY),
    cert:fs.readFileSync(process.env.OMF_HEALTH_TEST_TLS_CERT)
  }, (incoming,outgoing)=>{
    const upstream = http.request({hostname:'127.0.0.1',port:upstreamPort,method:incoming.method,path:incoming.url,
      headers:{...incoming.headers,'x-forwarded-proto':'https'}}, response=>{
      outgoing.writeHead(response.statusCode,response.headers)
      response.pipe(outgoing)
    })
    upstream.on('error',()=>{outgoing.writeHead(502);outgoing.end()})
    incoming.pipe(upstream)
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  return {
    origin:'https://127.0.0.1:'+server.address().port,
    close:()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections()})
  }
}

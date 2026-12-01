import { healthSlackConfig, HealthSlack } from '../services/healthSlackTransport'
import { healthSlackSweep } from '../services/healthSlackWorker'

export default defineNitroPlugin(nitro => {
  const config = healthSlackConfig()
  if (!config) return
  const slack = new HealthSlack(config)
  let running = false
  async function tick() {
    if (running) return
    running = true
    try { await healthSlackSweep(slack) }
    catch { console.error('[Finance] Slack health sweep failed') }
    finally { running = false }
  }
  void tick()
  const timer = setInterval(tick,300_000)
  timer.unref()
  nitro.hooks.hook('close', () => { clearInterval(timer) })
})

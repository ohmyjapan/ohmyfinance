import { runIntakeSellerPass } from '../services/financeIntakeSellerService'

export default defineNitroPlugin(() => {
  const configured = process.env.OMF_INTAKE_SELLER_PASS_MS
  if (configured !== undefined && Number(configured) === 0) return
  const every = Math.max(1000, Number(configured) || 60000)
  let running = false
  const tick = () => {
    if (running) return
    running = true
    runIntakeSellerPass(every).catch(error => console.error('[Finance] intake seller pass failed', error?.name || 'Error'))
      .finally(() => { running = false })
  }
  setTimeout(tick, 0).unref()
  setInterval(tick, every).unref()
})

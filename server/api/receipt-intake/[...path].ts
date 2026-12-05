import { defineEventHandler, getHeader, getQuery, setHeader } from 'h3'
import { fail, financeUser } from '../../services/financeService'
import { boundedBody } from '../../services/financeDraftService'
import { chatAgent } from '../../services/financeChatService'
import {
  assertIntakeSecret,
  attachReceiptInboxItem,
  claimInboxDocument,
  downloadReceiptInboxFile,
  finishInboxDocument,
  getReceiptIntakeConfig,
  ignoreReceiptInboxItem,
  ingestForwardedReceipt,
  listReceiptInbox,
  queueInboxExtraction,
  updateReceiptIntakeConfig,
  workerInboxDocument
} from '../../services/financeReceiptIntakeService'

const MAX_INBOUND_BODY = 25 * 1024 * 1024
const MAX_JSON_BODY = 400_000

async function readJson(event: any, limit: number) {
  try {
    return JSON.parse((await boundedBody(event, limit)).toString('utf8'))
  } catch (e: any) {
    if (e.statusCode) throw e
    fail(400, 'Invalid receipt intake request')
  }
}

export default defineEventHandler(async event => {
  setHeader(event, 'Cache-Control', 'no-store')
  const p = (event.path.split('?')[0].split('/api/receipt-intake/')[1] || '').split('/').filter(Boolean)

  try {
    // 1. Inbound email webhook from Cloudflare Email Routing Worker (shared secret)
    if (p.length === 1 && p[0] === 'inbound' && event.method === 'POST') {
      assertIntakeSecret(getHeader(event, 'x-omf-intake-secret'))
      return await ingestForwardedReceipt(await readJson(event, MAX_INBOUND_BODY))
    }

    // 2. Leased document extraction worker routes (same trust boundary as /api/finance-documents/worker/*)
    if (p[0] === 'worker') {
      const agent = await chatAgent(event)
      if (p.length === 2 && p[1] === 'claim' && event.method === 'POST') return await claimInboxDocument(agent)
      if (p.length === 3 && p[2] === 'file' && event.method === 'GET') {
        const { doc, bytes } = await workerInboxDocument(agent, p[1], getQuery(event).lease)
        setHeader(event, 'Content-Type', doc.mimeType)
        setHeader(event, 'Content-Length', bytes.length)
        setHeader(event, 'X-Content-Type-Options', 'nosniff')
        return bytes
      }
      if (p.length === 3 && p[2] === 'result' && event.method === 'POST') {
        return await finishInboxDocument(agent, p[1], await readJson(event, MAX_JSON_BODY))
      }
      fail(404, 'Receipt intake worker endpoint not found')
    }

    // 3. Owner-authenticated routes
    const ownerId = await financeUser(event)

    if (p.length === 3 && p[0] === 'accounts' && p[2] === 'config') {
      if (event.method === 'GET') return await getReceiptIntakeConfig(ownerId, p[1])
      if (event.method === 'POST') return await updateReceiptIntakeConfig(ownerId, p[1], await readJson(event, MAX_JSON_BODY))
    }

    if (p.length === 3 && p[0] === 'accounts' && p[2] === 'items' && event.method === 'GET') {
      const q = getQuery(event)
      return await listReceiptInbox(ownerId, p[1], {
        status: typeof q.status === 'string' ? q.status : undefined,
        importId: typeof q.importId === 'string' ? q.importId : undefined
      })
    }

    if (p.length === 3 && p[0] === 'items' && p[2] === 'file' && event.method === 'GET') {
      const { doc, bytes } = await downloadReceiptInboxFile(ownerId, p[1])
      setHeader(event, 'Content-Type', doc.mimeType)
      setHeader(event, 'Content-Length', bytes.length)
      setHeader(event, 'X-Content-Type-Options', 'nosniff')
      return bytes
    }

    if (p.length === 3 && p[0] === 'items' && p[2] === 'extract' && event.method === 'POST') {
      return await queueInboxExtraction(ownerId, p[1], await readJson(event, MAX_JSON_BODY))
    }

    if (p.length === 3 && p[0] === 'items' && p[2] === 'attach' && event.method === 'POST') {
      return await attachReceiptInboxItem(ownerId, p[1], await readJson(event, MAX_JSON_BODY))
    }

    if (p.length === 3 && p[0] === 'items' && p[2] === 'ignore' && event.method === 'POST') {
      return await ignoreReceiptInboxItem(ownerId, p[1])
    }

    fail(404, 'Receipt intake endpoint not found')
  } catch (e: any) {
    if (e.statusCode) throw e
    console.error('[Receipt intake] request failed', e?.name || 'Error')
    fail(500, '受信書類の処理に失敗しました。')
  }
})

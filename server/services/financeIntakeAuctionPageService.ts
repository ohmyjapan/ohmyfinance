import { setTimeout as pause } from 'node:timers/promises'
import { digest } from '../../shared/amex.mjs'
import { auctionSellerIdentity, readAuctionPage } from '../../shared/finance-intake-sellers.mjs'
import { IntakeAuctionPage } from '../models/FinanceIntakeLookup'
import { intakeLookupKey, queueIntakeLookup } from './financeIntakeLookupService'

const host = 'auctions.yahoo.co.jp'
const fixtureOrigin = process.env.OMF_INTAKE_AUCTION_ORIGIN || ''
const origin = /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(fixtureOrigin) && Number(fixtureOrigin.split(':').pop()) <= 65535
  ? fixtureOrigin : 'https://' + host
const configuredPause = Number(process.env.OMF_INTAKE_AUCTION_PAUSE_MS ?? 3000)
const pauseMs = Number.isFinite(configuredPause) && configuredPause >= 0 ? configuredPause : 3000
const pathFor = (id: string) => '/jp/auction/' + id
const dayInJapan = (at: number) => new Date(at + 9 * 3600000).toISOString().slice(0, 10)
export const auctionPageKey = (ownerId: string, id: string) => digest(JSON.stringify([String(ownerId), host, id]))

async function queueStore(page: any, sellerId: string) {
  const ownerId = String(page.ownerId), identity = auctionSellerIdentity(sellerId)
  await queueIntakeLookup({ ownerId, type: 'seller', host, identity, newestOrderAt: page.newestOrderAt, orderCreatedAt: page.orderCreatedAt,
    merchantUrl: 'https://' + host + pathFor(page.auctionId), merchant: sellerId })
  return intakeLookupKey(ownerId, 'seller', host, identity)
}

export async function queueAuctionPage(ownerId: string, id: string, newestOrderAt: Date, orderCreatedAt: Date) {
  const key = auctionPageKey(ownerId, id)
  await IntakeAuctionPage.updateOne({ key }, { $setOnInsert: { ownerId, auctionId: id, state: 'pending',
    newestOrderAt, orderCreatedAt, createdAt: new Date() } }, { upsert: true, timestamps: false })
  const newer = await IntakeAuctionPage.findOneAndUpdate({ key, newestOrderAt: { $lt: orderCreatedAt } },
    { $set: { newestOrderAt, orderCreatedAt } }, { new: true }).lean()
  if (newer?.state === 'store') await queueStore(newer, newer.sellerId)
}

async function fetchPage(id: string, signal: AbortSignal) {
  let status = 0
  try {
    const response = await fetch(origin + pathFor(id), { redirect: 'manual', credentials: 'omit', signal,
      headers: { 'User-Agent': 'OhMyFinance supplier research' } })
    status = response.status
    if (status !== 200) {
      await response.body?.cancel()
      const reason = status === 404 || status === 410 ? 'missing' : 'http_' + status
      return { state: 'unreadable', status, reason, retryable: status === 403 || status === 429 || status >= 500 }
    }
    const chunks: Uint8Array[] = []
    let bytes = 0
    const reader = response.body!.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > 2000000) {
        await reader.cancel()
        return { state: 'unreadable', status, reason: 'too_large', retryable: false }
      }
      chunks.push(value)
    }
    return { ...readAuctionPage(id, Buffer.concat(chunks).toString('utf8')), status, retryable: false }
  } catch {
    return { state: 'unreadable', status, reason: signal.aborted ? 'timeout' : 'connection', retryable: true }
  }
}

let lastRequestEnd = 0
export async function readWaitingAuctionPages(ownerIds: any[], intervalMs: number, started: Date) {
  // Leave the final steps time to finish before the next timer tick.
  const deadline = +started + intervalMs - Math.min(3000, Math.floor(intervalMs / 5))
  while (Date.now() < deadline) {
    const wait = lastRequestEnd + pauseMs - Date.now()
    if (wait > 0) {
      if (Date.now() + wait >= deadline) break
      await pause(wait)
    }
    const day = dayInJapan(Date.now())
    const page: any = await IntakeAuctionPage.findOne({ ownerId: { $in: ownerIds }, $or: [
      { state: 'pending' }, { state: 'unreadable', retryable: true, day: { $lt: day } }
    ] }).sort({ newestOrderAt: -1, _id: 1 }).lean()
    const remaining = deadline - Date.now()
    if (!page || remaining <= 0) break
    const signal = AbortSignal.timeout(Math.min(15000, remaining))
    const result = await fetchPage(page.auctionId, signal)
    lastRequestEnd = Date.now()
    // A pass reaching its own deadline leaves an unfinished read for its next turn.
    if (signal.aborted && remaining < 15000) break
    const sellerId = 'sellerId' in result ? result.sellerId : undefined
    const sellerKey = sellerId ? await queueStore(page, sellerId) : ''
    const current = await IntakeAuctionPage.findOneAndUpdate({ _id: page._id, state: page.state, day: page.day ?? null },
      { $set: { reason: '', ...result, day: dayInJapan(lastRequestEnd), sellerKey, sellerId: sellerId || '' } }, { new: true }).lean()
    if (current && sellerId && +current.newestOrderAt > +page.newestOrderAt) await queueStore(current, sellerId)
    if (result.status === 403 || result.status === 429) break
  }
}

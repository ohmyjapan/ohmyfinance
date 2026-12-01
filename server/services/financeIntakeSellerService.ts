import { ensureConnection } from '../config/database'
import { IntakeRecord, initializeIntake } from '../models/FinanceIntake'
import { IntakeLookup, IntakeLookupAccount, initializeIntakeLookups } from '../models/FinanceIntakeLookup'
import { intakeLookupKey, queueIntakeLookup } from './financeIntakeLookupService'
import { orderAddresses, sellerBlock, websiteBlock, websiteHost, workerFailures } from '../../shared/finance-intake-sellers.mjs'

const batchSize = 500
const overlapMs = 10 * 60 * 1000
const orderProjection = {
  updatedAt: 1, 'values.merchant': 1, 'values.merchantUrl': 1,
  'extra.ファイルの種類': 1, 'extra.出品者区分': 1, 'extra.商品URL（全件）': 1
} as const

async function scanAccount(account: any, started: Date) {
  const ownerId = String(account.ownerId)
  const catchingUp = !account.markAt || !!account.cursorId
  const filter: Record<string, any> = { ownerId, updatedAt: { $lte: started } }
  if (account.cursorId) {
    filter.$or = [{ updatedAt: { $gt: account.markAt } }, { updatedAt: account.markAt, _id: { $gt: account.cursorId } }]
  } else if (account.markAt) {
    filter.updatedAt.$gte = new Date(+account.markAt - overlapMs)
  }
  const query = IntakeRecord.find(filter, orderProjection).hint({ ownerId: 1, updatedAt: 1 }).sort({ updatedAt: 1, _id: 1 })
  if (catchingUp) query.limit(batchSize)
  const orders: any[] = await query.lean()
  const hosts = new Map<string, { first: number, newest: Date }>()
  orders.forEach((record, index) => {
    for (const address of [record.values?.merchantUrl, ...orderAddresses(record)]) {
      const host = websiteHost(address)
      if (host) hosts.set(host, { first: hosts.get(host)?.first ?? index, newest: record.updatedAt })
    }
  })
  let firstFailure = orders.length
  if (hosts.size) {
    const keys = [...hosts.keys()].map(host => intakeLookupKey(ownerId, 'website', host))
    const existing = await IntakeLookup.find({ ownerId, key: { $in: keys } }).select('host newestOrderAt').lean()
    const seen = new Map(existing.map(row => [row.host, +row.newestOrderAt]))
    for (const [host, { first, newest }] of hosts) {
      if ((seen.get(host) ?? -Infinity) >= +newest) continue
      try {
        await queueIntakeLookup({ ownerId, type: 'website', host, identity: '', newestOrderAt: newest,
          merchant: '', merchantUrl: 'https://' + host + '/' })
      } catch (error: any) {
        firstFailure = Math.min(firstFailure, first)
        console.error('[Finance] intake website row failed', error?.name || 'Error')
      }
    }
  }
  // Advance only the checkpoint we read. Another pass or a removed membership
  // cannot have its progress overwritten by this one.
  const checkpoint = { _id: account._id, markAt: account.markAt ?? null, cursorId: account.cursorId ?? null }
  if (catchingUp && (firstFailure < orders.length || orders.length === batchSize)) {
    const last = orders[firstFailure - 1]
    if (last) await IntakeLookupAccount.updateOne(checkpoint, { $set: { markAt: last.updatedAt, cursorId: last._id } })
  } else {
    const markAt = orders[firstFailure]?.updatedAt || started
    await IntakeLookupAccount.updateOne(checkpoint, { $set: { markAt }, $unset: { cursorId: '' } })
  }
}

let lastPassAt: Date | null = null
export const intakeSellerLastPass = () => lastPassAt

const startOfJstDay = (date: Date) => new Date(Math.floor((+date + 9 * 3600000) / 86400000) * 86400000 - 9 * 3600000)

async function retryWorkerFailures(ownerIds: any[], now: Date) {
  await IntakeLookup.updateMany({
    ownerId: { $in: ownerIds }, state: 'failed', failure: { $in: workerFailures },
    retryStopped: { $ne: true }, finishedAt: { $lt: startOfJstDay(now) }
  }, { $set: { state: 'queued', repeat: true, attempts: 0, queuedAt: now }, $inc: { revision: 1 } })
}

export async function runIntakeSellerPass() {
  await ensureConnection()
  await initializeIntakeLookups()
  const started = new Date()
  const accounts = await IntakeLookupAccount.find({ key: /^account:/ }).select('ownerId markAt cursorId').lean()
  if (accounts.length) {
    await initializeIntake()
    for (const account of accounts) {
      try { await scanAccount(account, started) }
      catch (error: any) { console.error('[Finance] intake order scan failed', error?.name || 'Error') }
    }
    try { await retryWorkerFailures(accounts.map(account => account.ownerId), started) }
    catch (error: any) { console.error('[Finance] intake worker retries failed', error?.name || 'Error') }
  }
  lastPassAt = started
}

export async function orderSellerBlocks(ownerId: string, records: any[]) {
  if (!await IntakeLookupAccount.exists({ key: 'account:' + ownerId, ownerId })) return null
  const hosts = new Set<string>()
  for (const record of records) {
    for (const address of [record.values?.merchantUrl, ...orderAddresses(record)]) {
      const host = websiteHost(address)
      if (host) hosts.add(host)
    }
  }
  const keys = [...hosts].map(host => intakeLookupKey(ownerId, 'website', host))
  const rows = keys.length ? await IntakeLookup.find({ ownerId, key: { $in: keys } })
    .select('host state kind failure shown correction retryStopped').lean() : []
  const websites = new Map(rows.map(row => [row.host, row]))
  return records.map(record => {
    const address = record.values?.merchantUrl || ''
    const website = websiteBlock(address, websites.get(websiteHost(address)))
    const sellers = orderAddresses(record).map(link => sellerBlock(record, link, websites.get(websiteHost(link))))
    return { website, sellers }
  })
}

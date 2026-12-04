import type { Types } from 'mongoose'
import { digest } from '../../shared/amex.mjs'
import { taxPageAddress } from '../../shared/finance-intake-sellers.mjs'
import { CustomerListLoad as Loads } from '../models/FinanceCustomerList'
import { IntakeLookup, IntakeLookupAccount } from '../models/FinanceIntakeLookup'
import { KnownNumber } from '../models/FinanceKnownNumber'
import { listKnownAnswers } from './financeCustomerListService'

// The one store of known registration numbers, read before any search is queued:
// pool 1 `confirmed` (a finished lookup of any account), then pool 2 `list` (a site
// row of any listed account's current customer list). Pool 3 is the web search.
// Customer corrections never enter it, and no answer tells which account it came from.
export type KnownType = 'website' | 'seller'
export type KnownItem = { type: KnownType, host: string, identity?: string }
export type KnownAnswer = {
  type: KnownType, host: string, identity: string, pool: 'confirmed' | 'list',
  company: string, number: string, kind: string, sources: string[], day: string, own: boolean
}
type LookupKey = (ownerId: string, type: 'number', host: string, identity: string) => string

const registryHost = new URL(taxPageAddress('')).hostname
const storeKey = (type: KnownType, host: string, identity: string, pool: string) => digest(JSON.stringify([type, host, identity, pool]))
export const knownItemKey = (type: KnownType, host: string, identity = '') => JSON.stringify([type, host, identity])

let prepared: Promise<unknown> | undefined
const prepare = () => prepared ??= KnownNumber.init()

// The newest finished load of every listed account: [{ _id: ownerId, loadId }].
export async function currentListLoads() {
  const owners = await IntakeLookupAccount.distinct('ownerId', { key: /^account:/ })
  if (!owners.length) return []
  return Loads.aggregate<{ _id: Types.ObjectId, loadId: Types.ObjectId }>([
    { $match: { ownerId: { $in: owners }, finishedAt: { $type: 'date' } } },
    { $sort: { ownerId: 1, finishedAt: -1, _id: -1 } },
    { $group: { _id: '$ownerId', loadId: { $first: '$_id' } } }
  ])
}

// The best answer per site or seller. An entry marked removed or set aside answers
// nothing. A list entry counts only while a listed account's current list holds it;
// the reader learns only whether its own list is one of them.
export async function readKnown(ownerId: string, items: KnownItem[]) {
  const answers = new Map<string, KnownAnswer>()
  if (!items.length) return answers
  const keys = new Set<string>()
  for (const item of items) {
    keys.add(storeKey(item.type, item.host, item.identity || '', 'confirmed'))
    if (item.type === 'website') keys.add(storeKey('website', item.host, '', 'list'))
  }
  const entries = await KnownNumber.find({ key: { $in: [...keys] }, removed: { $ne: true }, shared: { $ne: true } })
    .select('-_id type host identity pool company number kind sources day loadIds').lean()
  let holders: Map<string, string> | undefined
  for (const pool of ['confirmed', 'list']) {
    for (const entry of entries) {
      const key = knownItemKey(entry.type, entry.host, entry.identity || '')
      if (entry.pool !== pool || answers.has(key)) continue
      let own = false
      if (pool === 'list') {
        holders ??= new Map((await currentListLoads()).map(load => [String(load.loadId), String(load._id)]))
        const accounts = (entry.loadIds || []).map((id: unknown) => holders!.get(String(id))).filter(Boolean)
        if (!accounts.length) continue
        own = accounts.includes(String(ownerId))
      }
      answers.set(key, { type: entry.type, host: entry.host, identity: entry.identity || '', pool: entry.pool,
        company: entry.company || '', number: entry.number || '', kind: entry.kind || '',
        sources: entry.sources || [], day: entry.day || '', own })
    }
  }
  return answers
}

const sameIds = (a: unknown[] = [], b: unknown[] = []) => a.length === b.length && a.map(String).sort().join() === b.map(String).sort().join()

// Pool 2. Called with the hosts of the orders being scanned: writes the site rows that
// answer, and marks an entry removed when its host no longer has an agreed row. An
// unchanged entry is not written, so updatedAt marks a real change.
export async function feedListKnown(hosts: string[]) {
  if (!hosts.length) return
  await prepare()
  const keys = hosts.map(host => storeKey('website', host, '', 'list'))
  const [answers, existing] = await Promise.all([listKnownAnswers(hosts),
    KnownNumber.find({ key: { $in: keys } }).select('host company number day loadIds sourceRow removed').lean()])
  const stored = new Map(existing.map(entry => [entry.host, entry]))
  for (const [i, host] of hosts.entries()) {
    const answer = answers.get(host), entry = stored.get(host)
    if (!answer) {
      if (entry && !entry.removed) await KnownNumber.updateOne({ key: keys[i], removed: { $ne: true } }, { $set: { removed: true } })
      continue
    }
    if (entry && !entry.removed && entry.company === answer.company && entry.number === answer.number && entry.day === answer.day &&
        entry.sourceRow === answer.sourceRow && sameIds(entry.loadIds, answer.loadIds)) continue
    try {
      await KnownNumber.updateOne({ key: keys[i] }, {
        $set: { ...answer, kind: '自社販売', removed: false },
        $setOnInsert: { type: 'website', host, identity: '', pool: 'list' }
      }, { upsert: true })
    } catch (error: any) { if (error.code !== 11000) throw error }
  }
}

// Pool 1. After an ordinary lookup finishes: a found number is saved (again), and a
// lookup that finished without a number marks the saved one removed. A failed lookup
// leaves the saved number as it is.
export async function saveLookupNumber(row: any, fields: Record<string, any>) {
  if (row.taxJobNumber || fields.state !== 'ready') return
  if (row.type !== 'website' && row.type !== 'seller') return
  await prepare()
  const key = storeKey(row.type, row.host, row.identity || '', 'confirmed')
  const shown = fields.shown
  if (shown?.state !== 'found' || !shown.number) {
    await KnownNumber.updateOne({ key, removed: { $ne: true } }, { $set: { removed: true } })
    return
  }
  const next = { company: shown.company, number: shown.number, kind: fields.kind || '', sources: shown.sources || [], day: shown.day || '' }
  const entry: any = await KnownNumber.findOne({ key }).select('company number kind sources day removed').lean()
  if (entry && !entry.removed && entry.company === next.company && entry.number === next.number && entry.kind === next.kind &&
      entry.day === next.day && sameIds(entry.sources, next.sources)) return
  try {
    await KnownNumber.updateOne({ key }, {
      $set: { ...next, lookupId: row._id, removed: false },
      $setOnInsert: { type: row.type, host: row.host, identity: row.identity || '', pool: 'confirmed' }
    }, { upsert: true })
  } catch (error: any) { if (error.code !== 11000) throw error }
}

// A list site whose orders name several shops answers for no account from now on.
export async function setAsideListSite(host: string) {
  await KnownNumber.updateOne({ key: storeKey('website', host, '', 'list'), shared: { $ne: true } }, { $set: { shared: true } })
}

// After a list load: an entry none of the current lists holds is marked removed.
export async function dropStaleListKnown(currentLoadIds: Types.ObjectId[]) {
  await KnownNumber.updateMany({ pool: 'list', removed: { $ne: true }, loadIds: { $nin: currentLoadIds } }, { $set: { removed: true } })
}

// Entries written after the given moment, removed and set-aside ones included.
export function knownChangedSince(since: Date) {
  return KnownNumber.find({ updatedAt: { $gt: since } }).select('-_id type host updatedAt').lean<{ type: KnownType, host: string, updatedAt: Date }[]>()
}

// An account that shows a stored number has no lookup of its own. Give it the same
// `number` row the customer list pass writes, so the tax-office page is read for it.
export async function ensureNumberRows(ownerId: string, numbers: Iterable<string>, lookupKey: LookupKey) {
  const wanted = [...new Set(numbers)].filter(Boolean)
  if (!wanted.length) return
  const now = new Date()
  await IntakeLookup.bulkWrite(wanted.map(number => ({ updateOne: {
    filter: { ownerId, key: lookupKey(ownerId, 'number', registryHost, number) },
    update: { $setOnInsert: { type: 'number', host: registryHost, merchant: number, shown: { number },
      state: 'ready', repeat: false, revision: 0, newestOrderAt: now, createdAt: now, updatedAt: now } },
    upsert: true, timestamps: false
  } })))
}

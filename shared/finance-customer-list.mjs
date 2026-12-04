import { utils } from 'xlsx'
import { normalizeMerchant } from './finance-draft.mjs'
import { tNumberPattern } from './finance-company-public-research.mjs'
import { block, taxLine, websiteHost } from './finance-intake-sellers.mjs'
import { activeImportRows, sourceReferenceGroups } from './finance-import-overlap.mjs'
import { isPending } from './finance-pending.mjs'
import { money, purchaseDay } from './finance-payment-match.mjs'

const nameColumns = ['カード', '楽天銀行', 'PAYPAY銀行', '代引き']
const headers = ['会社名', 'T番号', 'T番号7', ...nameColumns]

// Only these errors may be returned to an uploader or printed by the command.
export class CustomerListError extends Error {
  constructor(message, statusCode = 400) {
    super(message)
    this.statusCode = statusCode
  }
}

function invalidCheckDigit(number) {
  // Japanese corporate numbers put the check digit before the twelve base digits.
  let sum = 0
  for (let i = 2; i < number.length; i++) sum += Number(number[i]) * (i % 2 === 0 ? 2 : 1)
  return Number(number[1]) !== 9 - sum % 9
}

export function usableListNumber(row) {
  return row.invalidNumber ? '' : row.number
}

function deliveryHost(name) {
  try {
    const url = new URL(name.includes('://') ? name : 'https://' + name)
    return url.hostname
  } catch { return '' }
}

export function readCustomerListSheet(sheet) {
  const range = utils.decode_range(sheet?.['!fullref'] || sheet?.['!ref'] || 'A1')
  const columns = new Map()
  for (let c = range.s.c; c <= range.e.c; c++) {
    const letter = utils.encode_col(c)
    const header = String(sheet?.[letter + '1']?.v ?? '').trim()
    if (headers.includes(header) && !columns.has(header)) columns.set(header, letter)
  }
  const missing = headers.filter(header => !columns.has(header))
  if (missing.length) throw new CustomerListError('Missing list headers: ' + missing.join(', '))
  if (range.e.r > 50000) throw new CustomerListError('Customer list exceeds 50000 data rows', 413)

  const rows = []
  const counts = { read: 0, kept: 0, noName: 0, noCompany: 0 }
  for (let sourceRow = 2; sourceRow <= range.e.r + 1; sourceRow++) {
    const cell = header => String(sheet[columns.get(header) + sourceRow]?.v ?? '')
    const company = cell('会社名'), numberCell = cell('T番号'), status = cell('T番号7')
    const names = nameColumns.map(column => ({ column, name: cell(column) })).filter(entry => entry.name.trim())
    if (!company.trim() && !numberCell.trim() && !status.trim() && !names.length) continue
    counts.read++
    if (!names.length) { counts.noName++; continue }
    if (!company.trim()) { counts.noCompany++; continue }
    const number = tNumberPattern.test(numberCell) ? numberCell : ''
    const invalidNumber = !!number && invalidCheckDigit(number)
    for (const { column, name } of names) {
      const foldedName = column === '代引き' ? deliveryHost(name.trim()) : normalizeMerchant(name)
      rows.push({ sourceRow, column, name, foldedName, company, numberCell, number, invalidNumber, status })
    }
  }
  counts.kept = rows.length
  return { rows, counts }
}

// Index the batch once. An order only visits the rows for its names.
export function indexCustomerListRows(rows) {
  const index = new Map(nameColumns.map(column => [column, new Map()]))
  for (const row of rows) {
    const names = index.get(row.column)
    if (!names.has(row.foldedName)) names.set(row.foldedName, [])
    names.get(row.foldedName).push(row)
  }
  return index
}

export function exactListMatch(index, columns, name) {
  const folded = normalizeMerchant(name)
  const rows = columns.flatMap(column => index.get(column).get(folded) || [])
  if (!rows.length) return { state: 'absent' }
  const first = rows.reduce((a, b) => a.sourceRow <= b.sourceRow ? a : b)
  const agree = rows.every(row => row.status === first.status && row.number === first.number &&
    (first.number || normalizeMerchant(row.company) === normalizeMerchant(first.company)))
  return agree ? { state: 'matched', row: first } : { state: 'conflict', count: rows.length }
}

export function orderStoreName(order, kinds) {
  return kinds.length && kinds.every(kind => kind === 'business') ? order.values?.merchant || '' : ''
}

// Batches arrive newest first, as in payment matching. An overlapping import
// keeps the same card payment key. Only its active expense lines are candidates.
export function cardExpenseLines(batches) {
  const forecasts = new Map()
  for (const batch of batches.filter(isPending)) {
    forecasts.set(String(batch._id), { card: String(batch.accountId), hash: batch.hash,
      keys: new Map(activeImportRows(batch).map(row => [row.line, row.key])) })
  }
  const lines = new Map()
  for (const batch of batches) {
    if (isPending(batch)) continue
    const cardAccountId = String(batch.accountId)
    // Bound statement rows are inactive unless they bill a specific forecast row.
    const boundKeys = new Map()
    for (const group of sourceReferenceGroups(batch)) {
      const target = group.targets[0], forecast = forecasts.get(target.importId)
      const billed = group.state === 'existing_import' && forecast?.card === cardAccountId && forecast.hash === target.sourceHash
      for (const [i, line] of group.lines.entries()) {
        boundKeys.set(line, billed ? forecast.keys.get(target.lines[i]) : undefined)
      }
    }
    for (const row of batch.rows) {
      const key = boundKeys.has(row.line) ? boundKeys.get(row.line) : row.key
      if (!key || row.kind !== 'expense' || !purchaseDay(row.purchaseDate)) continue
      const paymentKey = 'card:' + cardAccountId + ':' + key
      if (!lines.has(paymentKey)) lines.set(paymentKey, { paymentKey, cardAccountId,
        kind: 'card', name: row.description, date: row.purchaseDate, amount: row.amount })
    }
  }
  return [...lines.values()]
}

function orderAmount(order) {
  try { return money(order.values?.amount) } catch { return null }
}

function amountDayKey(card, date, amount) { return JSON.stringify([card, date, amount]) }

function daysAfter(date, days) {
  return new Date(Date.parse(date) + days * 86400000).toISOString().slice(0, 10)
}

export function chooseOrderFits(orders, pairs, batches, confirmedOrderIds, claimedPaymentKeys) {
  const buckets = new Map(), periods = new Map()
  for (const line of cardExpenseLines(batches)) {
    if (claimedPaymentKeys.has(line.paymentKey)) continue
    const key = amountDayKey(line.cardAccountId, line.date, line.amount)
    const bucket = buckets.get(key) || { lines: 0, orders: 0, line }
    bucket.lines++
    buckets.set(key, bucket)
  }
  for (const batch of batches) {
    if (isPending(batch) || !batch.period?.end) continue
    const card = String(batch.accountId), coverage = periods.get(card) || { end: '', ranges: [] }
    coverage.ranges.push(batch.period)
    if (batch.period.end > coverage.end) coverage.end = batch.period.end
    periods.set(card, coverage)
  }
  const fits = new Map(), candidates = new Map(), paying = new Map(), children = []
  for (const order of orders) {
    const id = String(order._id ?? order.id)
    if (order.archived || confirmedOrderIds.has(id)) continue
    const amount = orderAmount(order), kind = order.extra?.ファイルの種類
    if (amount === null && order.extra?.まとめ払い先 && kind === 'オークション送金リスト') {
      children.push([id, JSON.stringify([kind, order.extra.まとめ払い先])])
      continue
    }
    const card = pairs.get(order.extra?.決済方法), day = purchaseDay(order.values?.purchaseDate)
    if (!card || !day || amount === null) continue
    if (kind && order.values?.orderId) paying.set(JSON.stringify([kind, order.values.orderId]), id)
    const possible = [day, daysAfter(day, 1)].map(date => buckets.get(amountDayKey(card, date, amount))).filter(Boolean)
    if (possible.length) {
      for (const bucket of possible) bucket.orders++
      candidates.set(id, possible)
    } else {
      const coverage = periods.get(card)
      const reached = coverage && coverage.end >= daysAfter(day, 31) && coverage.ranges.some(p => p.start <= day && day <= p.end)
      fits.set(id, { state: reached ? 'none' : 'waiting', cardAccountId: card })
    }
  }
  for (const [id, possible] of candidates) {
    const [bucket] = possible
    fits.set(id, possible.length === 1 && bucket.lines === 1 && bucket.orders === 1 ?
      { state: 'one', ...bucket.line } : { state: 'several', cardAccountId: bucket.line.cardAccountId })
  }
  for (const [id, key] of children) {
    const parent = fits.get(paying.get(key))
    if (parent) fits.set(id, { ...parent, paidUnder: true, payingOrderId: paying.get(key) })
  }
  return fits
}

export function pairingCounts(orders, cards, batches, pairs) {
  const counts = new Map()
  for (const line of cardExpenseLines(batches)) {
    const key = amountDayKey(line.cardAccountId, line.date, line.amount)
    counts.set(key, (counts.get(key) || 0) + 1)
  }
  const byLabel = new Map()
  for (const order of orders) {
    const label = order.extra?.決済方法
    if (!label) continue
    if (!byLabel.has(label)) byLabel.set(label, new Map())
    const result = byLabel.get(label)
    const date = purchaseDay(order.values?.purchaseDate), amount = orderAmount(order)
    if (!date || amount === null) continue
    for (const card of cards) if (counts.get(amountDayKey(card, date, amount)) === 1) result.set(card, (result.get(card) || 0) + 1)
  }
  for (const label of pairs.keys()) if (!byLabel.has(label)) byLabel.set(label, new Map())
  return [...byLabel.keys()].sort().flatMap(label => cards.map(cardAccountId => ({ label, cardAccountId,
    sameDayOrders: byLabel.get(label).get(cardAccountId) || 0, paired: pairs.get(label) === cardAccountId })))
}

export function customerListLine(match, source, name, day) {
  const basis = { delivery: '購入サイトと表の代引きのホストが一致', confirmed: '確定した支払いの明細', fit: '金額と日付が一致する明細（未確認）',
    store: '店舗名がお客様の表の明細名と一致' }[source]
  const details = { source, name, day, ...(match.prefix ? { prefix: true } : {}) }
  if (match.state !== 'matched') {
    const message = match.state === 'conflict' ? 'お客様の表に同じ明細名が ' + match.count + ' 行あり、内容が異なります' :
      'お客様の表にこの明細名はありません'
    return { ...details, text: message + '（' + name + ' ・ 表の更新日 ' + day + '）' + (['confirmed', 'fit'].includes(source) ? ' · ' + basis : '') }
  }
  const { row } = match
  const parts = [row.company, row.number]
  if (row.status === '無') parts.push('適格請求書発行事業者の登録なし（無）')
  else if (row.status === '対象外') parts.push('対象外')
  else if (!row.number) parts.push('登録番号の記載なし')
  if (row.invalidNumber) parts.push('登録番号の形式が正しくありません')
  const shortText = 'お客様の表: ' + parts.filter(Boolean).join(' · ')
  const label = source === 'delivery' ? '代引き' : '明細名'
  return { ...details, ...(source === 'confirmed' ? { sourceRow: row.sourceRow } : {}),
    company: row.company, number: row.number, status: row.status,
    shortText: source === 'fit' || match.prefix ? shortText + '（未確認）' : shortText,
    text: shortText + '（' + label + ': ' + (['confirmed', 'fit'].includes(source) ? name : row.name) + ' ・ 表の更新日 ' + day + '） · ' + basis +
      (match.prefix ? ' · 明細名の先頭が表の明細名と一致（未確認）' : '') }
}

export function statementNames(name) {
  const folded = normalizeMerchant(name), names = [folded]
  for (let cut = folded.length - 1; cut > 0; cut--) {
    if (folded[cut] === ' ') names.push(folded.slice(0, cut))
  }
  return names
}

function statementMatch(index, columns, name) {
  const [exact, ...prefixes] = statementNames(name)
  const match = exactListMatch(index, columns, exact)
  if (match.state !== 'absent') return match
  for (const prefix of prefixes) {
    const found = exactListMatch(index, columns, prefix)
    if (found.state !== 'absent') return { ...found, prefix: true }
  }
  return match
}

export function orderCustomerList(index, storeName, host, day, payments = [], fit, paired = false) {
  const lines = payments.map(({ name, columns }) => customerListLine(statementMatch(index, columns, name), 'confirmed', name, day))
  if (!lines.length && fit?.state === 'one') {
    const line = customerListLine(statementMatch(index, ['カード'], fit.name), 'fit', fit.name, day)
    if (fit.paidUnder) line.text += ' · まとめ払い先の明細'
    lines.push(line)
  }
  if (!lines.length) {
    if (storeName) lines.push(customerListLine(exactListMatch(index, ['カード'], storeName), 'store', storeName, day))
    if (!lines[0]?.company || fit?.state === 'several') {
      const state = fit?.state || (paired ? 'waiting' : 'unpaired')
      const text = { waiting: '明細との照合前です', none: '金額と日付が一致する明細はありません',
        several: '金額と日付が一致する明細が複数あります', unpaired: 'このお支払い方法の明細はOMFにありません' }[state]
      lines.push({ source: 'payment', name: '', day, text: 'お客様の表: ' + text + (fit?.paidUnder ? ' · まとめ払い先の明細' : '') })
    }
  }
  if (host) {
    const delivery = exactListMatch(index, ['代引き'], host)
    if (delivery.state !== 'absent') lines.push(customerListLine(delivery, 'delivery', host, day))
  }
  return listAnswer(day, lines)
}

function listAnswer(day, lines) {
  return { day, lines, text: lines.map(line => line.text).join(' ／ ') || 'お客様の表: このお支払い方法の明細はOMFにありません',
    shortText: lines.map(line => line.shortText).filter(Boolean).join(' ／ ') }
}

export function listPageNumber(line) {
  return line.company && ['store', 'confirmed'].includes(line.source) && !line.prefix &&
    line.number && !invalidCheckDigit(line.number) ? line.number : ''
}

function standingBlock(original, row, line, purchaseDate, pages) {
  if (!line?.company || line.prefix || !['store', 'confirmed', 'delivery'].includes(line.source)) return original
  if (line.number && invalidCheckDigit(line.number)) return original
  if (row?.correction || row?.shown?.state === 'private' || row?.shown?.company || original.company) return original
  const registryLine = line.status === '無' ? 'お客様の表では適格請求書発行事業者の登録なし' :
    line.number ? taxLine(pages.get(line.number), purchaseDate) : 'お客様の表に登録番号の記載なし'
  return block({ ...original, company: line.company, number: line.number || '', registryLine,
    notes: [...(original.notes || []), 'お客様の表より'] })
}

export function applyListStanding(original, customerList, context, purchaseDate, pages = new Map()) {
  let sellers = original.sellers
  const oneSeller = sellers.length === 1 && !sellers[0].saved
  const confirmed = customerList.lines.filter(line => line.source === 'confirmed')
  const sameRow = confirmed.every(line => line.company && !line.prefix && line.sourceRow === confirmed[0].sourceRow)
  const deliveryLine = customerList.lines.find(line => line.source === 'delivery')
  const website = oneSeller ? standingBlock(original.website, context.mainSite, deliveryLine, purchaseDate, pages) : original.website
  const sellerSite = website.host === websiteHost(sellers[0]?.address) ? website :
    context.site?.correction?.company ? context.site.correction : context.site?.shown
  const lines = customerList.lines.map(line => {
    if (!line.company) return line
    const delivery = line.source === 'delivery'
    const target = delivery ? original.website : sellers.length === 1 ? original.sellers[0] : null
    const notes = []
    // A block the list itself answered is not a search result to compare the list with.
    if (target?.company && target.number && line.number && target.pool !== 'list') {
      notes.push(target.number === line.number ? '調査結果と同じ登録番号です' : '調査結果と登録番号が異なります')
    }
    const operator = !delivery && !context.own && sellerSite?.company &&
      ((line.number && line.number === sellerSite.number) || normalizeMerchant(line.company) === normalizeMerchant(sellerSite.company))
    if (operator) notes.push('サイト運営会社と同じです')
    const number = listPageNumber(line)
    if (number) notes.push(taxLine(pages.get(number), purchaseDate))
    if (!delivery && sameRow && oneSeller && context.business === 'business' && !operator && !context.seller?.correction) {
      sellers = [standingBlock(target, context.own ? context.site : context.seller, line, purchaseDate, pages)]
    }
    return notes.length ? { ...line, text: [line.text, ...notes].join(' · ') } : line
  })
  return { ...original, website, sellers, customerList: listAnswer(customerList.day, lines) }
}

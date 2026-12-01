// Account scoping and queue writes belong to the server. The pass, both order views
// and Navi share these address rules and customer-visible sentences.
import { normalizeMerchant } from './finance-draft.mjs'
import { FILE_TYPE_EXTRA, FILE_KINDS } from './finance-intake-filetypes.mjs'

export const websiteKinds = ['自社販売', '出店者が販売', '個人が出品', '出店者と個人']
const sellerKinds = ['事業者', '個人', '特定できない']
const rulings = [
  ['auctions.yahoo.co.jp', '/jp/auction/', 'auction'],
  ['jp.mercari.com', '/shops/', 'item'],
  ['jp.mercari.com', '/item/', 'private'],
  ['paypayfleamarket.yahoo.co.jp', '/', 'private'],
  ['item.fril.jp', '/', 'private']
]

function httpsAddress(value) {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' ? url : null
  } catch { return null }
}
export const websiteHost = address => httpsAddress(address)?.hostname || ''

export function auctionId(address) {
  // URL normalisation discards an explicit :443 and resolves dot segments.
  const match = /^https:\/\/auctions\.yahoo\.co\.jp(\/[^?#]*)(?:[?#].*)?$/i.exec(address)
  return match?.[1].match(/^\/jp\/auction\/([a-zA-Z0-9]+)\/?$/)?.[1] || ''
}

export function readAuctionPage(id, html) {
  const unreadable = { state: 'unreadable', reason: 'no_flag' }
  let json
  // HTML raw-text elements consume their contents up to their own closing tag.
  // Read the script's id attribute and parse the whole data block exactly once.
  const elements = /<!--[\s\S]*?-->|<(script|style|textarea|title)\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/\1\s*>/gi
  for (const element of html.matchAll(elements)) {
    if (element[1]?.toLowerCase() !== 'script') continue
    const attributes = element[2].matchAll(/\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)
    const attr = [...attributes].find(a => a[1].toLowerCase() === 'id')
    if ((attr?.[2] ?? attr?.[3] ?? attr?.[4]) !== '__NEXT_DATA__') continue
    if (json !== undefined) return unreadable
    json = element[3]
  }
  try {
    const item = JSON.parse(json).props.pageProps.initialState.item.detail.item
    if (item.auctionId !== id) return unreadable
    const seller = item.seller
    if (seller?.isStore === false) return { state: 'private' }
    if (seller?.isStore === true && typeof seller.aucUserId === 'string' && seller.aucUserId.trim()) {
      return { state: 'store', sellerId: seller.aucUserId }
    }
  } catch { /* A changed or missing data block cannot identify the seller. */ }
  return unreadable
}

export const auctionSellerIdentity = sellerId => 'seller-id:' +
  sellerId.replace(/[！-～]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0))

// The importer stores the order sheet's complete link column separated by spaces.
// A hand edit can change the primary URL. 購入サイト always uses that field itself.
export function orderAddresses(order) {
  const extra = order.extra || {}
  if (extra[FILE_TYPE_EXTRA] === FILE_KINDS['proxy-order-sheet'] && extra['商品URL（全件）']?.trim()) {
    return extra['商品URL（全件）'].trim().split(/\s+/)
  }
  return [order.values?.merchantUrl || '']
}

export function sellerTarget(order, address, website) {
  const url = httpsAddress(address)
  if (!url) return { kind: 'no-address' }
  let ruling = rulings.find(([host, start]) => url.host === host && url.pathname.startsWith(start))?.[2]
  if (ruling === 'auction' && !auctionId(address)) ruling = undefined
  if (ruling === 'auction') {
    if (order.extra?.[FILE_TYPE_EXTRA] !== FILE_KINDS['proxy-auction-remittance-list']) return { kind: 'auction' }
    if (order.extra['出品者区分'] !== 'STORE') return { kind: 'file-private' }
    const id = order.values?.merchant
    if (id) return { kind: 'seller-id', identity: auctionSellerIdentity(id) }
    return { kind: 'unknown' }
  }
  if (ruling === 'private') return { kind: 'private' }
  if (!ruling) {
    const kind = website?.correction?.kind || website?.kind
    if (kind === '自社販売') return { kind: 'own' }
    if (kind === '個人が出品') return { kind: 'site-private' }
    if (!kind && !website?.shown && !['failed', 'ready'].includes(website?.state)) return { kind: 'waiting-site' }
  }
  return { kind: 'item', identity: url.origin + url.pathname + url.search }
}

export const workerFailures = ['interpreter_failed', 'delivery_failed', 'timed_out', 'worker_lost']
export const retryableWorkerFailure = code => workerFailures.includes(code)
const validationFailures = ['result_refused', 'evidence_invalid', 'output_invalid', 'search_review_failed',
  'purpose_invalid', 'purpose_customer_conflict', 'search_scope_invalid', 'question_repeated']
export function failureText(code) {
  let reason = ''
  if (code === 'interpreter_failed' || code === 'delivery_failed') reason = '調査担当を実行できませんでした'
  else if (code === 'timed_out' || code === 'worker_lost') reason = '制限時間を過ぎました'
  else if (code === 'page_unreadable') reason = 'ページを読めませんでした'
  else if (code === 'non_public_source') reason = '会社を確認できる公開ページがありません'
  else if (validationFailures.includes(code)) reason = '調査結果を検証できませんでした'
  return reason ? '調査できませんでした（' + reason + '）' : '調査できませんでした'
}

function quotedPages(citations, pages, value) {
  return pages.filter(page => citations?.some(c => c.sourceId === page.id && c.quote && page.text.includes(c.quote) &&
    (!value || c.quote.includes(value))))
}

// Called after validateReport. Its citations may legitimately point at the job text.
// Project only fields supported by captured pages into the row that customers read.
export function sortLookupResult({ type, host, report, sources, day, website }) {
  const pages = sources.filter(p => p.kind === 'web' && websiteHost(p.url))
  const own = p => websiteHost(p.url) === host
  const finding = report.findings?.find(f => f.field === 'companyInfo' && f.basis === 'reasoned')
  const allowed = type === 'website' ? websiteKinds : sellerKinds
  const kindPages = type === 'website' ? pages.filter(own) : pages
  const kind = allowed.includes(finding?.value) && quotedPages(finding.citations, kindPages).length ? finding.value : ''
  const supplier = report.supplier
  const names = supplier?.legalName ? quotedPages(supplier.citations, pages, supplier.legalName) : []
  const numbers = supplier?.invoiceNumber ? quotedPages(supplier.citations, pages, supplier.invoiceNumber) : []
  const number = numbers.length ? supplier.invoiceNumber : ''
  const taxAddress = 'https://www.invoice-kohyo.nta.go.jp/regno-search/detail?selRegNo=' + number.slice(1)
  const namePage = names.find(own) || names.find(p => p.url !== taxAddress) || names[0]
  if (!namePage) {
    let state = 'no-company'
    if (type === 'seller' && kind === '個人') state = 'private'
    if (type === 'seller' && kind === '特定できない') state = 'unidentified'
    return { kind, shown: { state, day } }
  }
  const numberPage = numbers.find(own) || numbers[0]
  const used = [...new Set([namePage, numberPage].filter(Boolean))]
  const external = [...new Set(used.filter(p => !own(p)).map(p => websiteHost(p.url)))]
  const notes = external.map(other => '販売ページとは別のサイト（' + other + '）の記載です')
  if (number && names.every(p => p.url === taxAddress) && numberPage.url !== taxAddress) notes.push('会社名は国税庁公表サイトの登録名です')
  if (type === 'seller' && website) {
    if (number && number === website.number) notes.push('サイト運営会社と同じ登録番号です')
    else if (normalizeMerchant(supplier.legalName) === normalizeMerchant(website.company)) notes.push('サイト運営会社と同じ会社名です')
  }
  const shopName = type === 'website' && supplier.shopName && pages.some(p => own(p) && p.text.includes(supplier.shopName)) ? supplier.shopName : ''
  return { kind, shown: { state: 'found', day, company: supplier.legalName, number, shopName, notes,
    sources: [...new Set(used.map(p => own(p) ? p.url : websiteHost(p.url)))] } }
}

const noAddress = 'アドレスがありません'
const pending = '未調査'
const dated = (text, day) => day ? text + '（' + day + '）' : text
const privateAt = (basis, day) => '個人の出品（' + basis + (day ? '・' + day : '') + '）'

function presented(row, role) {
  if (!row) return { status: pending }
  const correction = row.correction
  if (correction?.private) return { status: privateAt('お客様の訂正') }
  const shown = correction?.company
    ? { state: 'found', company: correction.company, number: correction.number, notes: [dated('お客様の訂正', correction.day)] }
    : row.shown
  if (shown?.state === 'found') {
    return { company: shown.company, number: shown.number || '', shopName: shown.shopName || '', sources: shown.sources || [],
      notes: shown.notes || [], registryLine: shown.number ? '国税庁公表サイトを確認中' : '登録番号の記載なし' }
  }
  if (shown?.state === 'private') return { status: privateAt('販売ページの調査結果', shown.day) }
  if (shown?.state === 'unidentified') return { status: dated('このページでは販売者を特定できません', shown.day) }
  if (shown?.state === 'no-company') return { status: dated(role === 'website' ? '運営会社は見つかりませんでした' : '会社情報は見つかりませんでした', shown.day) }
  if (row.state === 'failed' || shown?.state === 'failed') {
    const failure = row.failure || shown?.failure
    const notes = retryableWorkerFailure(failure) && !row.retryStopped ? ['次回の定期処理でもう一度調べます'] : []
    return { status: failureText(failure), notes }
  }
  return { status: role === 'website' ? '運営会社を調査中' : '調査中' }
}

function block(fields) {
  const { host, merchant, shopName, company, number, status, registryLine, notes = [], sources = [], saved } = fields
  const shortText = (saved ? [saved.company, saved.number] : [host && (shopName || host), company, number, status]).filter(Boolean).join(' · ')
  const text = [saved?.text, merchant, host, shopName, company, number, status, registryLine, ...notes, ...sources].filter(Boolean).join(' · ')
  return { ...fields, shortText, text }
}

export function websiteBlock(address, row) {
  const host = websiteHost(address)
  return block(host ? { host, ...presented(row, 'website') } : { status: noAddress })
}

const auctionReasons = { missing: 'ページがありません', no_flag: 'ページにストア表示がありません' }
function auctionDisplay(page) {
  if (page?.state === 'private') return { status: privateAt('オークションページで確認', page.day) }
  if (page?.state === 'unreadable') return { status: 'ストアか個人か確認できませんでした（' +
    (Object.hasOwn(auctionReasons, page.reason) ? auctionReasons[page.reason] : 'ページを読めませんでした') + '）',
    notes: page.retryable ? ['次回の定期処理でもう一度読みます'] : [] }
  return { status: 'オークションページを確認中' }
}

export function sellerBlock(order, address, website, seller, auctionPage) {
  const { kind } = sellerTarget(order, address, website)
  let fields
  if (kind === 'no-address') fields = { status: noAddress }
  else if (!website) fields = { status: pending }
  else if (kind === 'file-private') fields = { status: privateAt('ファイルにSTORE表示なし') }
  else if (kind === 'private') fields = { status: '個人の出品' }
  else if (kind === 'site-private') fields = { status: privateAt('サイトの調査結果') }
  else if (kind === 'waiting-site') fields = { status: 'サイトを調査中' }
  else if (kind === 'own') {
    fields = presented(website, 'website')
    fields.notes = [...(fields.notes || []), 'サイトの調査結果: 自社販売']
  } else if (kind === 'auction' && auctionPage?.state !== 'store') fields = auctionDisplay(auctionPage)
  else fields = presented(seller, 'seller')
  const merchant = order.values?.merchant || ''
  const company = order.values?.supplierName || '', number = order.values?.invoiceNumber || ''
  const saved = company || number ? { company, number, text: ['この受付に保存された会社名・登録番号', company, number].filter(Boolean).join(' · ') } : undefined
  return block({ merchant, ...fields, ...(saved ? { saved } : {}) })
}

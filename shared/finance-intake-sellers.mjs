// Account scoping and queue writes belong to the server. The pass, both order views
// and Navi share these address rules and customer-visible sentences.
import { normalizeMerchant } from './finance-draft.mjs'
import { FILE_TYPE_EXTRA, FILE_KINDS } from './finance-intake-filetypes.mjs'
import { quoteShowsNumber } from './finance-research.mjs'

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
    // Only a site whose shops sell for themselves gets one lookup per product page. A site
    // without a kind (waiting, failed, or finished without one) keeps its items waiting.
    if (kind !== '出店者が販売' && kind !== '出店者と個人') return { kind: 'waiting-site' }
  }
  return { kind: 'item', identity: url.origin + url.pathname + url.search }
}

export function sellerBusinessKind(order, address, website, auctionPage) {
  const target = sellerTarget(order, address, website)
  if (['file-private', 'private', 'site-private'].includes(target.kind)) return 'private'
  if (target.kind === 'seller-id') return 'business'
  if (target.kind === 'auction') {
    if (auctionPage?.state === 'store') return 'business'
    if (auctionPage?.state === 'private') return 'private'
    return 'unsettled'
  }
  if (target.kind !== 'item' && target.kind !== 'own') return 'unsettled'
  const url = httpsAddress(address)
  if (rulings.some(([host, start, kind]) => kind === 'item' && url.host === host && url.pathname.startsWith(start))) return 'business'
  const kind = website?.correction?.kind || (website?.state !== 'failed' && website?.kind)
  return kind === '自社販売' || kind === '出店者が販売' ? 'business' : 'unsettled'
}

export const workerFailures = ['interpreter_failed', 'delivery_failed', 'timed_out', 'worker_lost']
export const retryableWorkerFailure = code => workerFailures.includes(code)
// A lookup that failed for a reason of its own is tried again this many times, then stays failed.
export const lookupRetryLimit = 3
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

// `shows` is the test a quote must pass for the value: letter for letter unless the caller says otherwise.
function quotedPages(citations, pages, value, shows = (quote, text) => quote.includes(text)) {
  return pages.filter(page => citations?.some(c => c.sourceId === page.id && c.quote && page.text.includes(c.quote) &&
    (!value || shows(c.quote, value))))
}

// No public-suffix list exists here. Under these second-level country suffixes a site
// name has three labels (shop.co.jp); everywhere else two.
const countrySecondLevels = ['co', 'or', 'ne', 'ac', 'go', 'ed', 'gr', 'lg']
function siteLabels(labels) {
  const last = labels.length - 1
  return last >= 1 && labels[last].length === 2 && countrySecondLevels.includes(labels[last - 1]) ? 3 : 2
}

// A page belongs to the site of a lookup when the hosts are equal, one is a subdomain of
// the other, or the page is the www host beside the lookup host. Another shop's host on
// the same platform is a different site.
export function sameSite(lookupHost, pageHost) {
  if (!lookupHost || !pageHost) return false
  if (lookupHost === pageHost) return true
  const site = lookupHost.split('.'), page = pageHost.split('.')
  const under = (child, parent) => parent.length >= siteLabels(parent) && child.length > parent.length &&
    child.slice(-parent.length).join('.') === parent.join('.')
  if (under(site, page) || under(page, site)) return true
  const parent = site.slice(1)
  return page[0] === 'www' && parent.length >= siteLabels(parent) && page.slice(1).join('.') === parent.join('.')
}

// Called after validateReport. Its citations may legitimately point at the job text.
// Project only fields supported by captured pages into the row that customers read.
// The caller passes public sources only: pages, and PDFs the worker read from a public address.
export function sortLookupResult({ type, host, report, sources, day, website }) {
  const pages = sources.filter(p => (p.kind === 'web' || p.kind === 'document') && websiteHost(p.url))
  const own = p => websiteHost(p.url) === host
  const site = p => sameSite(host, websiteHost(p.url))
  const finding = report.findings?.find(f => f.field === 'companyInfo' && f.basis === 'reasoned')
  const allowed = type === 'website' ? websiteKinds : sellerKinds
  const kindPages = type === 'website' ? pages.filter(site) : pages
  const kind = allowed.includes(finding?.value) && quotedPages(finding.citations, kindPages).length ? finding.value : ''
  const supplier = report.supplier
  const numbers = supplier?.invoiceNumber ? quotedPages(supplier.citations, pages, supplier.invoiceNumber, quoteShowsNumber) : []
  const number = numbers.length ? supplier.invoiceNumber : ''
  const names = supplier?.legalName ? quotedPages(supplier.citations, pages, supplier.legalName) : []
  const outsideTaxOffice = p => websiteHost(p.url) !== taxHost
  const registeredNamePage = names.find(p => {
    if (!number || outsideTaxOffice(p)) return false
    const page = capturedTaxPage(number, [p])
    return page?.state === 'registered' && page.name === supplier.legalName
  })
  const namePage = names.find(p => own(p) && outsideTaxOffice(p)) || names.find(outsideTaxOffice) || registeredNamePage
  if (!namePage) {
    let state = 'no-company'
    if (type === 'seller' && kind === '個人') state = 'private'
    if (type === 'seller' && kind === '特定できない') state = 'unidentified'
    return { kind, shown: { state, day } }
  }
  const numberPage = numbers.find(own) || numbers[0]
  const used = [...new Set([namePage, numberPage].filter(p => p && outsideTaxOffice(p)))]
  const external = [...new Set(used.filter(p => !own(p)).map(p => websiteHost(p.url)))]
  const notes = external.map(other => '販売ページとは別のサイト（' + other + '）の記載です')
  if (namePage === registeredNamePage && outsideTaxOffice(numberPage)) notes.push('会社名は国税庁公表サイトの登録名です')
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

const taxHost = 'www.invoice-kohyo.nta.go.jp'
const taxPath = '/regno-search/detail'
export const taxPageAddress = number => 'https://' + taxHost + taxPath + '?selRegNo=' + number.slice(1)
const taxLabels = ['登録番号', '氏名又は名称', '登録年月日', '取消年月日', '失効年月日', '最終更新年月日', '本店又は主たる事務所の所在地']
const taxSource = '出典：国税庁適格請求書発行事業者公表サイト（国税庁）'

function isDay(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(value)
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === value
}

function reiwaDay(value) {
  const parts = /^令和(元|[1-9]\d*)年(\d{1,2})月(\d{1,2})日$/.exec(value)
  if (!parts) return ''
  const year = 2018 + (parts[1] === '元' ? 1 : Number(parts[1]))
  const iso = [year, parts[2].padStart(2, '0'), parts[3].padStart(2, '0')].join('-')
  return isDay(iso) && iso >= '2019-05-01' ? iso : ''
}

export function readTaxPage(text) {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  if (!lines.some(line => taxLabels.includes(line)) && lines.some(line => line.includes('検索対象の登録番号は存在しません'))) {
    return { state: 'absent' }
  }
  const start = lines.indexOf('最新情報')
  const history = lines.indexOf('履歴情報', start + 1)
  const latest = start < 0 ? [] : lines.slice(start + 1, history < 0 ? undefined : history)
  const value = label => {
    const i = latest.indexOf(label)
    return i >= 0 && i === latest.lastIndexOf(label) && !taxLabels.includes(latest[i + 1]) ? latest[i + 1] || '' : ''
  }
  const number = value('登録番号').replace(/\s/g, '')
  const name = value('氏名又は名称'), registered = reiwaDay(value('登録年月日')), updated = reiwaDay(value('最終更新年月日'))
  const unknown = /^T\d{13}$/.test(number) ? { state: 'unrecognised', number } : { state: 'unrecognised' }
  if (!unknown.number || !name || !registered || !updated) return unknown
  const result = { state: 'registered', number, name, registered, updated }
  for (const [label, key] of [['取消年月日', 'cancelled'], ['失効年月日', 'expired']]) {
    if (!latest.includes(label)) continue
    const day = reiwaDay(value(label))
    if (!day) return unknown
    result[key] = day
  }
  return result
}

export function capturedTaxPage(number, sources) {
  for (const source of sources) {
    if (source.kind !== 'web') continue
    const url = httpsAddress(source.url)
    if (!url || url.host !== taxHost || url.pathname !== taxPath) continue
    if (url.searchParams.getAll('selRegNo').length !== 1 || url.searchParams.get('selRegNo') !== number.slice(1)) continue
    const page = readTaxPage(source.text)
    if (page.number && page.number !== number) continue
    const day = new Date(Date.parse(source.capturedAt) + 9 * 3600000).toISOString().slice(0, 10)
    return { ...page, number, day, url: source.url }
  }
  return null
}

export function taxLine(page, purchaseDate) {
  if (!page) return '国税庁公表サイトを確認中'
  if (page.state === 'unread') return '国税庁公表サイトを読めませんでした'
  if (page.state === 'unrecognised') return '国税庁公表サイトのページを読み取れませんでした'
  if (page.state === 'absent') return '国税庁公表サイトにこの番号はありません（閲覧日 ' + page.day + '）'
  const purchase = isDay(purchaseDate) ? purchaseDate : ''
  const end = [['取消日', page.cancelled], ['失効日', page.expired]].filter(([, day]) => day).sort((a, b) => a[1].localeCompare(b[1]))[0]
  const usePurchase = purchase && (purchase <= page.day || (end && purchase >= end[1]))
  const at = usePurchase ? purchase : page.day
  const when = usePurchase ? '購入日（' + purchase + '）' : '閲覧日（' + page.day + '）時点'
  const dates = ['登録日 ' + page.registered]
  if (usePurchase) dates.push('閲覧日 ' + page.day)
  let status
  if (at < page.registered) status = when + 'は登録日（' + page.registered + '）より前です' + (usePurchase ? '（閲覧日 ' + page.day + '）' : '')
  else if (end && at >= end[1]) status = when + 'は' + end[0] + '（' + end[1] + '）以後です（' + dates.join('・') + '）'
  else {
    if (end) dates.push(end.join(' '))
    status = when + (usePurchase ? 'に' : 'で') + '登録あり（' + dates.join('・') + '）'
  }
  if (!usePurchase && purchase > page.day) status += '。購入日はそれより後です'
  return '国税庁公表サイト: ' + status
}

// The store of known numbers answers before a search. The account's own row still wins
// when it carries a correction, a company or a private ruling (the test the customer list
// uses). Otherwise the stored entry stands in as a found site or seller, marked `known`.
// A winning row without a kind takes the stored kind when both show the same number.
export function withKnown(row, entry) {
  if (!entry) return row
  if (row?.correction || row?.shown?.company || row?.shown?.state === 'private') {
    const number = row.correction?.company ? row.correction.number : row.shown?.number
    return !row.kind && entry.kind && number && number === entry.number ? { ...row, kind: entry.kind } : row
  }
  return { state: 'ready', kind: entry.kind || '', taxPage: entry.taxPage,
    shown: { state: 'found', company: entry.company, number: entry.number, sources: entry.sources || [], day: entry.day },
    known: { pool: entry.pool, day: entry.day, own: entry.own === true } }
}

function knownNote(known) {
  if (known.pool === 'list') return known.own ? 'お客様の表より' : '保存済みの番号（銀行・カードの表）'
  return dated('保存済みの番号', known.day && '調査日 ' + known.day)
}

function failedLine(row) {
  const shown = row.shown
  const failure = row.failure || shown?.failure
  // Another automatic try is coming: after an outage, or while the row has tries left.
  const coming = retryableWorkerFailure(failure) && !row.retryStopped || (row.retries || 0) < lookupRetryLimit
  const notes = coming ? ['次回の定期処理でもう一度調べます'] : []
  return { status: failureText(failure), notes }
}

function presented(row, role, purchaseDate) {
  if (!row) return { status: pending }
  const correction = row.correction
  if (correction?.private) return { status: privateAt('お客様の訂正') }
  const shown = correction?.company
    ? { state: 'found', company: correction.company, number: correction.number, notes: [dated('お客様の訂正', correction.day)] }
    : row.shown
  if (shown?.state === 'found') {
    const page = shown.number && row.taxPage?.number === shown.number ? row.taxPage : null
    const notes = [...(shown.notes || [])]
    if (page?.state === 'registered' && normalizeMerchant(page.name) !== normalizeMerchant(shown.company)) {
      notes.push('国税庁の登録名は「' + page.name + '」です（ページの記載と一致しません）')
    }
    // Only a block backed by the store carries `pool` and its note. A block without
    // `pool` is the web search's own line.
    if (row.known) notes.push(knownNote(row.known))
    return { company: shown.company, number: shown.number || '', shopName: shown.shopName || '', sources: shown.sources || [],
      notes, registryLine: shown.number ? taxLine(page, purchaseDate) : '登録番号の記載なし',
      ...(page?.day ? { registrySource: taxSource + '（閲覧日 ' + page.day + '）' } : {}),
      ...(row.known ? { pool: row.known.pool } : {}) }
  }
  if (shown?.state === 'private') return { status: privateAt('販売ページの調査結果', shown.day) }
  if (shown?.state === 'unidentified') return { status: dated('このページでは販売者を特定できません', shown.day) }
  if (shown?.state === 'no-company') {
    // A seller lookup without a company is tried again like a failed one: its line says so while a try is left.
    const coming = role !== 'website' && (row.retries || 0) < lookupRetryLimit
    return { status: dated(role === 'website' ? '運営会社は見つかりませんでした' : '会社情報は見つかりませんでした', shown.day),
      ...(coming ? { notes: ['次回の定期処理でもう一度調べます'] } : {}) }
  }
  if (row.state === 'failed' || shown?.state === 'failed') return failedLine(row)
  return { status: role === 'website' ? '運営会社を調査中' : '調査中' }
}

// The items of a site without a kind wait for the site. Say why: the site's search
// failed, or it finished (its tax-office page may still be read) without saying who sells.
function waitingSite(site) {
  if (site.state === 'failed' || site.shown?.state === 'failed') return failedLine(site)
  if (site.shown && (site.state === 'ready' || site.taxJobNumber)) {
    return { status: '販売者の種別を確認できませんでした',
      notes: site.known || site.siteRetried ? [] : ['次回の定期処理でもう一度調べます'] }
  }
  return { status: 'サイトを調査中' }
}

export function block(fields) {
  const { host, merchant, shopName, company, number, status, registryLine, registrySource, notes = [], sources = [], saved } = fields
  const shortText = (saved ? [saved.company, saved.number] : [host && (shopName || host), company, number, status]).filter(Boolean).join(' · ')
  const text = [saved?.text, merchant, host, shopName, company, number, status, registryLine, ...notes, ...sources, registrySource].filter(Boolean).join(' · ')
  return { ...fields, shortText, text }
}

export function websiteBlock(address, row, purchaseDate) {
  const host = websiteHost(address)
  return block(host ? { host, ...presented(row, 'website', purchaseDate) } : { status: noAddress })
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
  else if (seller?.correction?.business && ['queued', 'working'].includes(seller.state) && !seller.taxJobNumber) fields = { status: '調査中' }
  else if (seller?.correction && (!seller.correction.reread || seller.finishedAt >= seller.correction.at)) {
    fields = presented(seller, 'seller', order.values?.purchaseDate)
  }
  else if (!website) fields = { status: pending }
  else if (kind === 'file-private') fields = { status: privateAt('ファイルにSTORE表示なし') }
  else if (kind === 'private') fields = { status: '個人の出品' }
  else if (kind === 'site-private') fields = { status: privateAt(website.correction?.kind ? 'お客様の訂正' : 'サイトの調査結果') }
  // A seller the account itself found (not a stored stand-in) keeps its line while its site has no kind.
  else if (kind === 'waiting-site') fields = !seller?.known && (seller?.shown?.company || seller?.shown?.state === 'private') ? presented(seller, 'seller', order.values?.purchaseDate) : waitingSite(website)
  else if (kind === 'own') {
    fields = presented(website, 'website', order.values?.purchaseDate)
    // A site answered by a customer list was never searched: its own note already says where the answer came from.
    if (website.known?.pool !== 'list') {
      fields.notes = [...(fields.notes || []), website.correction?.kind ? 'お客様の訂正: 自社販売' : 'サイトの調査結果: 自社販売']
    }
  } else if (kind === 'auction' && auctionPage?.state !== 'store') fields = auctionDisplay(auctionPage)
  else fields = presented(seller, 'seller', order.values?.purchaseDate)
  const merchant = order.values?.merchant || ''
  const company = order.values?.supplierName || '', number = order.values?.invoiceNumber || ''
  const saved = company || number ? { company, number, text: ['この受付に保存された会社名・登録番号', company, number].filter(Boolean).join(' · ') } : undefined
  return block({ merchant, ...fields, ...(saved ? { saved } : {}) })
}

// node --test scripts/finance-intake-sellers.test.mjs
// lookups:15 exercises the shared rules with invented orders. The five public address
// prefixes below are inputs to a pure function. This suite opens no URL.
import { test } from 'node:test'
import assert from 'node:assert/strict'

const rules = () => import('../shared/finance-intake-sellers.mjs')
const url = 'https://shop.example.invalid/items/1'
const auction = 'https://auctions.yahoo.co.jp/jp/auction/Test1'
const record = (merchant = '', extra = {}) => ({ values: { merchant, merchantUrl: url }, extra })
const store = (name, mark = 'STORE') => record(name, { 'ファイルの種類': 'オークション送金リスト', '出品者区分': mark })
const site = { state: 'ready', kind: '出店者が販売' }
const day = '2020-01-02'

test('lookups:23 read the current registration fields in captured tax-office text', async () => {
  const { readTaxPage, websiteBlock, sortLookupResult, taxPageAddress } = await rules()
  const number = 'T1234567800001', name = '株式会社架空小径'
  const heading = '登録番号で検索\n' + name + 'の情報\n最新情報\n'
  const details = ['登録番号', [...number].join(' '), '法人番号は登録番号からＴを除いた番号です。',
    '氏名又は名称', name, '登録年月日', '令和5年10月1日']
  const footer = ['最終更新年月日', '令和6年2月29日', '履歴情報', '登録年月日', '令和3年1月1日']
  const page = (...middle) => heading + [...details, ...middle, ...footer].join('\n')
  const base = { state: 'registered', number, name, registered: '2023-10-01', updated: '2024-02-29' }
  const address = ['本店又は主たる事務所の所在地', '架空市']
  assert.deepEqual(readTaxPage(page(...address)), base)
  const sources = [
    { id: 'shop', kind: 'web', url, text: number },
    { id: 'registry', kind: 'web', url: taxPageAddress(number), text: page(...address), capturedAt: '2024-12-15T00:00:00Z' }
  ]
  const supplier = { legalName: name, invoiceNumber: number, citations: [{ sourceId: 'shop', quote: number }, { sourceId: 'registry', quote: name }] }
  const { shown } = sortLookupResult({ type: 'website', host: new URL(url).host, sources, report: { supplier }, day })
  assert.deepEqual(shown.notes, ['会社名は国税庁公表サイトの登録名です'], 'tax-office name has its dedicated attribution')
  assert.deepEqual(shown.sources, [url], 'tax office is credited separately from seller sources')
  for (const [label, key] of [['失効年月日', 'expired'], ['取消年月日', 'cancelled']]) {
    assert.deepEqual(readTaxPage(page(label, '令和7年1月1日', ...address)), { ...base, [key]: '2025-01-01' })
    const capture = { ...base, [key]: '2025-01-01', day: '2024-12-15' }
    const line = purchase => websiteBlock(url, { taxPage: capture, shown: { state: 'found', company: name, number } }, purchase).registryLine
    const end = label.replace('年月日', '日')
    assert.equal(line('2024-12-31'), '国税庁公表サイト: 閲覧日（2024-12-15）時点で登録あり（登録日 2023-10-01・' + end + ' 2025-01-01）。購入日はそれより後です')
    for (const purchase of ['2025-01-01', '2025-01-02']) {
      assert.equal(line(purchase), '国税庁公表サイト: 購入日（' + purchase + '）は' + end + '（2025-01-01）以後です（登録日 2023-10-01・閲覧日 2024-12-15）')
    }
  }
  const person = page().replaceAll(name, '架空 花子').replace('法人番号は登録番号からＴを除いた番号です。\n', '')
  assert.deepEqual(readTaxPage(person), { ...base, name: '架空 花子' })
  assert.deepEqual(readTaxPage('登録番号で検索\n検索対象の登録番号は存在しません。'), { state: 'absent' })
  for (const invalid of [page().replace('氏名又は名称\n', ''), page().replace('登録年月日\n', ''),
    page().replace('最終更新年月日', '変更日'), person.replace('架空 花子\n登録年月日', '登録年月日'),
    page('取消年月日', '令和6年2月30日'), page().replace('令和5年10月1日', '令和5年13月1日'),
    page().replace('最新情報', '旧情報'), page().replace('氏名又は名称', '検索対象の登録番号は存在しません。')]) {
    assert.equal(readTaxPage(invalid).state, 'unrecognised')
  }
})

// The tax office prints the number with a space between its characters. A number proved only by
// that line stays on the order; the company name and the site kind are still read letter for letter.
test('known numbers: a number quoted from the spaced tax-office line is kept on the order', async () => {
  const { sortLookupResult, taxPageAddress } = await rules()
  const number = 'T1234567800001', name = '株式会社架空小径', spaced = [...number].join(' ')
  const taxText = ['登録番号で検索', name + 'の情報', '最新情報', '登録番号', spaced, '氏名又は名称', name,
    '登録年月日', '令和5年10月1日', '本店又は主たる事務所の所在地', '架空市', '最終更新年月日', '令和6年2月29日', '履歴情報'].join('\n')
  const sources = [
    { id: 'shop', kind: 'web', url, text: name + ' が販売します。' },
    { id: 'registry', kind: 'web', url: taxPageAddress(number), text: taxText, capturedAt: '2024-12-15T00:00:00Z' }
  ]
  const shown = (invoiceNumber, quote, legalName = name) => sortLookupResult({ type: 'seller', host: new URL(url).host, sources, day,
    report: { supplier: { legalName, invoiceNumber, citations: [{ sourceId: 'shop', quote: legalName }, { sourceId: 'registry', quote }] } } }).shown
  assert.deepEqual([shown(number, spaced).company, shown(number, spaced).number], [name, number], 'number quoted from the spaced line')
  assert.deepEqual(shown(number, spaced).sources, [url], 'the tax office is credited separately')
  assert.equal(shown(number, '登録番号\n' + spaced + '\n氏名又は名称').number, number, 'a quote of several lines')
  // The same line does not prove another number, and a quote that is not on the page proves nothing.
  assert.deepEqual([shown('T1234567800002', spaced).company, shown('T1234567800002', spaced).number], [name, ''], 'a spaced different number')
  assert.equal(shown(number, spaced + ' 9').number, '', 'quote not on the captured page')
  assert.equal(shown(number, '登録番号').number, '', 'number in no quote')
  // The company name stays letter for letter: a page that prints the name spaced does not prove it.
  const spacedName = [...name].join(' ')
  const onlySpaced = sortLookupResult({ type: 'seller', host: new URL(url).host, day,
    sources: [{ id: 'shop', kind: 'web', url, text: spacedName }, sources[1]],
    report: { supplier: { legalName: name, invoiceNumber: number, citations: [{ sourceId: 'shop', quote: spacedName }, { sourceId: 'registry', quote: spaced }] } } }).shown
  assert.equal(onlySpaced.state, 'no-company')
})

test('lookups:21 canonical auction address and case-sensitive ID', async () => {
  const { auctionId } = await rules()
  for (const suffix of ['', '/', '?variant=2', '/?variant=2#detail', '#detail']) assert.equal(auctionId(auction + suffix), 'Test1')
  for (const invalid of [auction.replace('https:', 'http:'), auction.replace('.jp/', '.jp:443/'),
    auction.replace('.jp/', '.jp:8443/'), auction.replace('.jp/', '.jp.example.invalid/'),
    auction + '-2', auction + '/detail', auction.replace('Test1', ''), auction.replace('/Test1', '/other/../Test1')]) {
    assert.equal(auctionId(invalid), '', invalid)
  }
})

test('lookups:21 read only the matched auction in the single NEXT_DATA script', async () => {
  const { readAuctionPage } = await rules()
  const wrap = data => '<script type="application/json" id="__NEXT_DATA__">' + data + '</script>'
  const script = (seller, auctionId = 'Test1') => wrap(JSON.stringify({
    props: { pageProps: { initialState: { item: { detail: { item: { auctionId, seller } } } } } }
  }))
  const seller = { isStore: true, aucUserId: 'DemoShop' }
  assert.deepEqual(readAuctionPage('Test1', script(seller)), { state: 'store', sellerId: 'DemoShop' })
  assert.deepEqual(readAuctionPage('Test1', script({ isStore: false })), { state: 'private' })
  const unreadable = { state: 'unreadable', reason: 'no_flag' }
  assert.deepEqual(readAuctionPage('Test1', script({ ...seller, isStore: 'true' })), unreadable, 'text-flag')
  assert.deepEqual(readAuctionPage('Test1', '<p>"isStore":true</p>' + script({ ...seller, isStore: false })),
    { state: 'private' }, 'flag-elsewhere')
  for (const html of ['', script(seller) + script(seller), wrap('bad json'), script(seller, 'test1'),
    script({ isStore: true }), script({ aucUserId: 'Demo', isBestStore: true, isCertifiedStore: true, isStoreYpaymentUser: true }),
    wrap(JSON.stringify({ seller })), '<script data-id="__NEXT_DATA__">' + script(seller).split('>')[1] + '></script>']) {
    assert.deepEqual(readAuctionPage('Test1', html), unreadable)
  }
})

test('lookups:15 website and the five address starts', async () => {
  const { websiteHost, sellerTarget } = await rules()
  assert.equal(websiteHost('https://SHOP.Example.Invalid/another?q=yes#part'), 'shop.example.invalid')
  for (const invalid of ['', '/items/1', 'bad url', 'http://shop.example.invalid/']) assert.equal(websiteHost(invalid), '')
  for (const [address, kind] of [
    [auction, 'auction'], ['https://jp.mercari.com/shops/product/Invented', 'item'],
    ['https://jp.mercari.com/item/Invented', 'private'], ['https://paypayfleamarket.yahoo.co.jp/item/Invented', 'private'],
    ['https://item.fril.jp/Invented', 'private'], ['https://jp.mercari.com/items/Invented', 'waiting-site'],
    ['https://item.fril.jp.example.invalid/Invented', 'waiting-site']
  ]) assert.equal(sellerTarget(record(), address, { state: 'queued' }).kind, kind, address)
})

test('lookups:15 seller identities preserve case, ignore letter width and follow item addresses', async () => {
  const { sellerTarget } = await rules()
  const id = name => sellerTarget(store(name), auction, site).identity
  assert.ok(id('StoreOne'))
  assert.notEqual(id('StoreOne'), id('storeone'), 'seller-id-case')
  assert.equal(id('ＳｔｏｒｅＯｎｅ'), id('StoreOne'), 'seller-id-width')
  const shop = record('Invented store', { 'ファイルの種類': 'ショップ注文リスト' })
  const item = address => sellerTarget(shop, address, site).identity
  assert.ok(item(url))
  assert.notEqual(item(url), item(url + '0'), 'shop-item-address')
  assert.notEqual(item(url), item(url + '?offer=2'))
  assert.equal(item(url), item(url + '#detail'))
})

test('lookups:15 website and seller display states', async () => {
  const { websiteBlock, sellerBlock } = await rules()
  const found = { state: 'ready', kind: '自社販売', shown: { state: 'found', day, company: '株式会社架空空色',
    shopName: '空色商店', number: 'T1234567800001', sources: [url] } }
  const missing = { state: 'ready', shown: { state: 'no-company', day } }
  for (const [address, row, expected] of [
    ['', null, ['アドレスがありません']], [url, null, ['shop.example.invalid', '未調査']],
    [url, { state: 'queued' }, ['運営会社を調査中']], [url, { state: 'working' }, ['運営会社を調査中']],
    [url, found, ['空色商店', '株式会社架空空色', 'T1234567800001', '国税庁公表サイトを確認中', url]],
    [url, missing, ['運営会社は見つかりませんでした', day]],
    [url, { state: 'failed', failure: 'page_unreadable' }, ['調査できませんでした（ページを読めませんでした）']],
    [url, { ...found, correction: { company: '訂正商会', number: '', day } }, ['訂正商会', 'お客様の訂正', day]]
  ]) for (const s of expected) assert.ok(websiteBlock(address, row).text.includes(s), s)
  for (const [order, address, website, seller, page, expected] of [
    [record(), '', null, null, null, ['アドレスがありません']],
    [record(), url, null, null, null, ['未調査']],
    [record(), 'https://jp.mercari.com/item/Invented', site, null, null, ['個人の出品']],
    [store('One', ''), auction, site, null, null, ['個人の出品（ファイルにSTORE表示なし）']],
    [record(), auction, site, null, null, ['オークションページを確認中']],
    [record(), auction, site, null, { state: 'private', day }, ['個人の出品（オークションページで確認', day]],
    [record(), auction, site, null, { state: 'unreadable', reason: 'missing' }, ['ストアか個人か確認できませんでした', 'ページがありません']],
    [record(), url, { state: 'working' }, null, null, ['サイトを調査中']],
    [record(), url, found, null, null, ['株式会社架空空色', 'サイトの調査結果: 自社販売']],
    [record(), url, { ...site, kind: '個人が出品' }, null, null, ['個人の出品（サイトの調査結果）']],
    [record(), url, site, { state: 'queued' }, null, ['調査中']],
    [record(), url, site, missing, null, ['会社情報は見つかりませんでした', day]],
    [record(), url, site, { state: 'ready', shown: { state: 'private', day } }, null, ['個人の出品（販売ページの調査結果', day]],
    [record(), url, site, { state: 'ready', shown: { state: 'unidentified', day } }, null, ['このページでは販売者を特定できません', day]],
    [record(), url, site, { correction: { company: '訂正商会', day } }, null, ['訂正商会', 'お客様の訂正', day]]
  ]) for (const s of expected) assert.ok(sellerBlock(order, address, website, seller, page).text.includes(s), s)
})

test('lookups:15 kinds and failure reasons', async () => {
  const { sellerTarget, failureText } = await rules()
  for (const [kind, decision] of [['自社販売', 'own'], ['出店者が販売', 'item'], ['個人が出品', 'site-private'],
    ['出店者と個人', 'item'], ['', 'waiting-site']]) {
    assert.equal(sellerTarget(record(), url, { state: 'ready', kind }).kind, decision, kind)
  }
  // A site without a kind never fans out to one lookup per product page, whatever its state.
  for (const website of [{ state: 'failed', failure: 'page_unreadable', shown: { state: 'failed', failure: 'page_unreadable' } },
    { state: 'ready', shown: { state: 'found', company: '株式会社架空空色', number: 'T1234567800001' } },
    { state: 'ready', shown: { state: 'no-company', day } }, { state: 'queued' }]) {
    assert.equal(sellerTarget(record(), url, website).kind, 'waiting-site', website.state + ' site without a kind')
  }
  assert.equal(sellerTarget(record(), 'https://jp.mercari.com/shops/product/Invented', { state: 'failed' }).kind, 'item', 'a ruled marketplace keeps its rule')
  for (const [codes, reason] of [
    [['interpreter_failed', 'delivery_failed'], '調査担当を実行できませんでした'],
    [['timed_out', 'worker_lost'], '制限時間を過ぎました'],
    [['result_refused', 'evidence_invalid', 'output_invalid', 'search_review_failed', 'purpose_invalid',
      'purpose_customer_conflict', 'search_scope_invalid', 'question_repeated'], '調査結果を検証できませんでした'],
    [['non_public_source'], '会社を確認できる公開ページがありません'],
    [['page_unreadable'], 'ページを読めませんでした']
  ]) for (const code of codes) assert.equal(failureText(code), '調査できませんでした（' + reason + '）', code)
  assert.equal(failureText('invented-unknown'), '調査できませんでした')
})

test('known numbers: the seller line of a site without a kind says why its items wait', async () => {
  const { sellerBlock } = await rules()
  const found = { state: 'ready', shown: { state: 'found', day, company: '株式会社架空空色', number: 'T1234567800001' } }
  const line = website => sellerBlock(record(), url, website, null, null)
  assert.equal(line({ state: 'failed', failure: 'page_unreadable', shown: { state: 'failed', failure: 'page_unreadable' } }).status,
    '調査できませんでした（ページを読めませんでした）')
  assert.deepEqual(line({ state: 'failed', failure: 'worker_lost' }).notes, ['次回の定期処理でもう一度調べます'])
  assert.deepEqual([line(found).status, line(found).notes], ['販売者の種別を確認できませんでした', ['次回の定期処理でもう一度調べます']])
  assert.deepEqual(line({ ...found, siteRetried: true }).notes, [], 'no second retry is promised')
  // The tax-office page of a found number is read as a follow-up job on the same row.
  assert.equal(line({ ...found, state: 'queued', taxJobNumber: 'T1234567800001' }).status, '販売者の種別を確認できませんでした')
  assert.equal(line({ ...found, state: 'queued', siteRetried: true }).status, 'サイトを調査中', 'the retry itself is a search')
  assert.equal(line({ state: 'working' }).status, 'サイトを調査中')
  assert.equal(line(found).company, undefined, 'the site company is not offered as the seller')
})

// A failed lookup is tried again by itself: 12 hours later, three times. The line promises the next
// try only while one is coming. A worker outage keeps its own promise until its retries are stopped.
test('known numbers: a failed line promises another try only while one is left', async () => {
  const { websiteBlock, sellerBlock, lookupRetryLimit } = await rules()
  const note = '次回の定期処理でもう一度調べます'
  assert.equal(lookupRetryLimit, 3)
  const failed = (failure, more = {}) => ({ state: 'failed', failure, shown: { state: 'failed', failure }, ...more })
  for (const retries of [undefined, 0, 1, 2]) {
    assert.deepEqual(websiteBlock(url, failed('page_unreadable', { retries })).notes, [note], 'tries left at ' + retries)
  }
  assert.deepEqual(websiteBlock(url, failed('page_unreadable', { retries: 3 })).notes, [], 'no try left after the third')
  assert.deepEqual(websiteBlock(url, failed('result_refused', { retries: 4 })).notes, [])
  assert.equal(websiteBlock(url, failed('page_unreadable', { retries: 3 })).status, '調査できませんでした（ページを読めませんでした）')
  // A seller line and the waiting line of a failed site follow the same count.
  assert.deepEqual(sellerBlock(record(), url, site, failed('output_invalid'), null).notes, [note])
  assert.deepEqual(sellerBlock(record(), url, site, failed('output_invalid', { retries: 3 }), null).notes, [])
  assert.deepEqual(sellerBlock(record(), url, failed('page_unreadable', { retries: 2 }), null, null).notes, [note])
  assert.deepEqual(sellerBlock(record(), url, failed('page_unreadable', { retries: 3 }), null, null).notes, [])
  // The outage note is unchanged, whatever the count. Once its retries are stopped the row follows the count.
  assert.deepEqual(websiteBlock(url, failed('worker_lost')).notes, [note])
  assert.deepEqual(websiteBlock(url, failed('worker_lost', { retries: 3 })).notes, [note])
  assert.deepEqual(websiteBlock(url, failed('timed_out', { retryStopped: true, retries: 2 })).notes, [note])
  assert.deepEqual(websiteBlock(url, failed('timed_out', { retryStopped: true, retries: 3 })).notes, [])
})

// A seller lookup that finished with no company found is tried again under the same rule, so its line
// carries the same promise while a try is left. A site without a company is not retried: its line never does.
test('known numbers: a seller line without a company promises another try only while one is left', async () => {
  const { websiteBlock, sellerBlock } = await rules()
  const note = '次回の定期処理でもう一度調べます'
  const missing = retries => ({ state: 'ready', shown: { state: 'no-company', day }, ...(retries === undefined ? {} : { retries }) })
  for (const retries of [undefined, 0, 1, 2]) {
    const line = sellerBlock(record(), url, site, missing(retries), null)
    assert.equal(line.status, '会社情報は見つかりませんでした（' + day + '）')
    assert.deepEqual(line.notes, [note], 'tries left at ' + retries)
    assert.ok(line.text.includes(note), 'the promise is part of the searched text at ' + retries)
  }
  for (const retries of [3, 4]) {
    const line = sellerBlock(record(), url, site, missing(retries), null)
    assert.equal(line.status, '会社情報は見つかりませんでした（' + day + '）')
    assert.ok(!line.text.includes(note) && !(line.notes || []).includes(note), 'no try left at ' + retries)
  }
  // The retry itself is waiting or running: the line still shows the last result and its promise.
  assert.deepEqual(sellerBlock(record(), url, site, { ...missing(1), state: 'queued' }, null).notes, [note])
  // The site line, and the seller line of a site that sells its own goods (the site's line stands there).
  for (const retries of [undefined, 0, 1, 2, 3]) {
    const row = missing(retries)
    assert.equal(websiteBlock(url, row).status, '運営会社は見つかりませんでした（' + day + '）')
    assert.ok(!websiteBlock(url, row).text.includes(note), 'the site line promises a retry at ' + retries)
    assert.ok(!sellerBlock(record(), url, { ...row, kind: '自社販売' }, null, null).text.includes(note), 'the site’s line under 販売者 promises a retry at ' + retries)
  }
})

// A seller found while its site said 出店者が販売 keeps its line when the site is searched again and
// that search fails or finishes without a kind. Only the account's own answer does: everything else waits.
test('known numbers: a seller the account found stays on the order while its site has no kind', async () => {
  const { sellerBlock, withKnown } = await rules()
  const company = '架空販売株式会社', number = 'T1234567800044'
  const found = { state: 'ready', kind: '事業者', shown: { state: 'found', day, company, number, sources: [url] } }
  const entry = { pool: 'confirmed', company, number, kind: '事業者', sources: [url], day, own: false }
  const failure = { state: 'failed', failure: 'output_invalid', shown: { state: 'failed', failure: 'output_invalid' } }
  const refused = '調査できませんでした（調査結果を検証できませんでした）'
  for (const [label, website, waiting] of [
    ['ready without a kind', { state: 'ready', kind: '', shown: { state: 'found', day, company: '架空モール株式会社' } }, '販売者の種別を確認できませんでした'],
    ['failed', { ...failure, kind: '' }, refused],
    ['queued again after a failure', { state: 'queued', kind: '', shown: failure.shown }, refused]
  ]) {
    const line = seller => sellerBlock(record(), url, website, seller, null)
    const own = line(found)
    assert.deepEqual([own.company, own.number, own.status], [company, number, undefined], 'found seller under a site ' + label)
    assert.deepEqual([own.registryLine, own.notes, own.sources], ['国税庁公表サイトを確認中', [], [url]], 'the seller’s own line, not the site’s: ' + label)
    assert.equal(line({ state: 'ready', shown: { state: 'private', day } }).status, '個人の出品（販売ページの調査結果・' + day + '）', 'private ruling under a site ' + label)
    const none = line(null)
    assert.deepEqual([none.status, none.company], [waiting, undefined], 'an item without a seller waits under a site ' + label)
    for (const [name, seller] of [['stored stand-in', withKnown(undefined, entry)], ['failed', failure], ['queued', { state: 'queued' }],
      ['no company', { state: 'ready', shown: { state: 'no-company', day } }], ['unidentified', { state: 'ready', shown: { state: 'unidentified', day } }],
      ['no row', undefined]]) {
      assert.deepEqual(line(seller), none, name + ' seller under a site ' + label + ' shows the waiting line')
    }
  }
})

test('known numbers: a stored entry stands in unless the row holds its own answer', async () => {
  const { withKnown, websiteBlock, sellerBlock, sellerTarget } = await rules()
  const entry = { pool: 'confirmed', company: '株式会社架空空色', number: 'T1234567800001', kind: '自社販売', sources: [url], day, own: false }
  assert.equal(withKnown(undefined, undefined), undefined)
  const queued = { state: 'queued' }
  assert.equal(withKnown(queued, null), queued, 'no entry leaves the row as it is')
  for (const row of [undefined, queued, { state: 'working' }, { state: 'failed', failure: 'page_unreadable', shown: { state: 'failed', failure: 'page_unreadable' } },
    { state: 'ready', shown: { state: 'no-company', day } }]) {
    const block = websiteBlock(url, withKnown(row, entry))
    assert.deepEqual([block.company, block.number, block.pool, block.sources], [entry.company, entry.number, 'confirmed', [url]], row?.state || 'no row')
    assert.deepEqual(block.notes, ['保存済みの番号（調査日 ' + day + '）'])
    assert.equal(sellerTarget(record(), url, withKnown(row, entry)).kind, 'own')
  }
  const corrected = { state: 'ready', correction: { company: '訂正商会', number: '', day } }
  const privateRuling = { state: 'ready', shown: { state: 'private', day } }
  const foundElsewhere = { state: 'ready', kind: '出店者が販売', shown: { state: 'found', day, company: '別の架空会社', number: 'T1234567800002' } }
  for (const row of [corrected, privateRuling, foundElsewhere, { state: 'queued', correction: { kind: '個人が出品' } }]) {
    assert.equal(withKnown(row, entry), row, 'the account’s own answer wins')
    assert.equal(websiteBlock(url, withKnown(row, entry)).pool, undefined)
  }
  // A winning row without a kind takes the stored kind only when both show the same number.
  const kindless = { state: 'ready', shown: { state: 'found', day, company: entry.company, number: entry.number } }
  assert.equal(withKnown(kindless, entry).kind, '自社販売')
  assert.equal(withKnown(kindless, entry).known, undefined)
  assert.equal(withKnown({ ...kindless, shown: { ...kindless.shown, number: 'T1234567800002' } }, entry).kind, undefined)
  // The list wording depends on whose list answered; a list site was never searched.
  const listed = { ...entry, pool: 'list' }
  assert.deepEqual(websiteBlock(url, withKnown(undefined, { ...listed, own: true })).notes, ['お客様の表より'])
  assert.deepEqual(websiteBlock(url, withKnown(undefined, listed)).notes, ['保存済みの番号（銀行・カードの表）'])
  assert.deepEqual(sellerBlock(record(), url, withKnown(undefined, listed), null, null).notes, ['保存済みの番号（銀行・カードの表）'])
  assert.deepEqual(sellerBlock(record(), url, withKnown(undefined, entry), null, null).notes,
    ['保存済みの番号（調査日 ' + day + '）', 'サイトの調査結果: 自社販売'])
  // A block that is not backed by the store keeps exactly its fields.
  const own = { state: 'ready', kind: '自社販売', shown: { state: 'found', day, company: entry.company, number: entry.number, sources: [url] } }
  assert.ok(!('pool' in websiteBlock(url, own)))
  // A stored seller stands in for a waiting seller row, with the tax-office page the account read.
  const taxPage = { state: 'registered', number: entry.number, name: entry.company, registered: '2023-10-01', updated: '2024-02-29', day: '2024-12-15', url }
  const seller = sellerBlock(record(), url, site, withKnown(queued, { ...entry, kind: '事業者', taxPage }), null)
  assert.deepEqual([seller.company, seller.pool], [entry.company, 'confirmed'])
  assert.match(seller.registryLine, /登録あり/)
})

test('known numbers: a site kind may be quoted from the same site only', async () => {
  const { sameSite, sortLookupResult } = await rules()
  for (const [lookup, page, same] of [
    ['shop.example.invalid', 'shop.example.invalid', true],
    ['shop.mall.example.invalid', 'mall.example.invalid', true], ['mall.example.invalid', 'help.mall.example.invalid', true],
    ['shop.mall.example.invalid', 'www.mall.example.invalid', true],
    ['shop.mall.example.invalid', 'other.mall.example.invalid', false], ['shop.example.invalid', 'elsewhere.example.invalid', false],
    ['mall.co.jp', 'help.mall.co.jp', true], ['shop.mall.co.jp', 'www.mall.co.jp', true],
    ['one.co.jp', 'two.co.jp', false], ['one.co.jp', 'www.co.jp', false], ['one.co.jp', 'co.jp', false],
    ['one.example', 'example', false], ['', 'shop.example.invalid', false]
  ]) assert.equal(sameSite(lookup, page), same, lookup + ' / ' + page)
  const result = pageHost => sortLookupResult({ type: 'website', host: 'shop.mall.example.invalid', day, sources: [
    { id: 'guide', kind: 'web', url: 'https://' + pageHost + '/guide', text: '各店舗が販売します。' }
  ], report: { findings: [{ field: 'companyInfo', basis: 'reasoned', value: '出店者が販売', citations: [{ sourceId: 'guide', quote: '各店舗が販売します。' }] }] } }).kind
  assert.equal(result('mall.example.invalid'), '出店者が販売')
  assert.equal(result('www.mall.example.invalid'), '出店者が販売')
  assert.equal(result('other.mall.example.invalid'), '')
  // A PDF the worker read from a public address can carry the number; the page still carries the name.
  const number = 'T1234567800001', name = '株式会社架空空色', pdf = 'https://shop.mall.example.invalid/docs/invoice.pdf'
  const { shown } = sortLookupResult({ type: 'website', host: 'shop.mall.example.invalid', day, sources: [
    { id: 'page', kind: 'web', url: 'https://shop.mall.example.invalid/company', text: name },
    { id: 'pdf', kind: 'document', url: pdf, text: '登録番号 ' + number }
  ], report: { supplier: { legalName: name, shopName: '', invoiceNumber: number,
    citations: [{ sourceId: 'page', quote: name }, { sourceId: 'pdf', quote: number }] } } })
  assert.deepEqual([shown.company, shown.number, shown.sources.includes(pdf)], [name, number, true])
})

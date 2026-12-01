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
    ['出店者と個人', 'item'], ['', 'item']]) {
    assert.equal(sellerTarget(record(), url, { state: 'ready', kind }).kind, decision, kind)
  }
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

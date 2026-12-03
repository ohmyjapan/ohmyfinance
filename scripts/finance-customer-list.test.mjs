// node --test scripts/finance-customer-list.test.mjs. Every value below is invented.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import XLSX from 'xlsx'
import * as list from '../shared/finance-customer-list.mjs'
import * as parties from '../shared/finance-intake-sellers.mjs'

test('list:1 reads twelve source rows from one sheet and keeps one entry per name', async () => {
  const headers = ['会社名', 'T番号', 'T番号7', 'カード', '楽天銀行', 'PAYPAY銀行', '代引き']
  // The rightmost digit weighs one and its neighbour weighs two.
  const valid = 'T6000000000011', invalid = 'T5000000000011'
  const data = [
    ['Invented A', valid, 'T', 'Ａ０１', 'Invented bank A'],
    ['Invented B', invalid, 'T', '', '', 'Invented bank B'],
    ['Invented C', 'previous ' + valid, 'T', 'Invented C'],
    ['Invented D', '無', '無', 'Invented D'],
    ['Invented E', '不明', '無', 'Invented E'],
    ['Invented F', '', 'T', '', '', '', 'https://First.Example.Invalid/order/7'],
    ['Invented G', '分類用の文', '対象外', 'Invented G'],
    ['Invented H', valid, '無', 'Invented H'],
    ['Invented I', '123', 'T', '', 'Invented I'],
    ['Invented J', 'T123', 'T', 'Invented J'],
    ['Invented without name', valid, 'T'],
    ['', valid, 'T', 'Invented without company']
  ]
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([headers, ...data]), 'Invented')
  const bytes = XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })
  const sheet = XLSX.read(bytes).Sheets.Invented
  const module = new URL('../shared/finance-customer-list.mjs', import.meta.url)
  assert.ok(existsSync(module), 'list:1 no list reader to produce the eleven named entries')
  const { readCustomerListSheet, usableListNumber } = await import(module)
  const { rows, counts } = readCustomerListSheet(sheet)
  assert.deepEqual(counts, { read: 12, kept: 11, noName: 1, noCompany: 1 })
  assert.deepEqual(rows.map(row => row.sourceRow), [2, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
  assert.deepEqual(rows.map(r => r.column), ['カード', '楽天銀行', 'PAYPAY銀行', 'カード', 'カード', 'カード', '代引き', 'カード', 'カード', '楽天銀行', 'カード'])
  assert.deepEqual(rows.map(r => r.number), [valid, valid, invalid, '', '', '', '', '', valid, '', ''])
  assert.equal(rows[0].name, 'Ａ０１')
  assert.equal(rows[0].foldedName, 'a01')
  assert.equal(rows[6].foldedName, 'first.example.invalid')
  assert.equal(rows[6].name, data[5][6])
  for (const row of rows) {
    const source = data[row.sourceRow - 2]
    assert.deepEqual([row.company, row.numberCell, row.status], source.slice(0, 3))
  }
  assert.equal(usableListNumber(rows[0]), valid)
  assert.equal(rows[2].invalidNumber, true)
  assert.equal(usableListNumber(rows[2]), '', 'a failed check digit cannot supply a block number')
})

const loadDay = '2031-11-03'
const columns = ['カード']
const inventedNumber = 'T6000000000011'
const entry = (overrides = {}) => ({
  sourceRow: 2, column: 'カード', name: 'Ｓａｍｐｌｅ　１２', foldedName: 'sample 12',
  company: 'Invented Studio', number: inventedNumber, status: 'T', invalidNumber: false, ...overrides
})
function lineFor(rows, name = 'Sample 12', selected = columns) {
  const index = list.indexCustomerListRows(rows)
  const match = list.exactListMatch(index, selected, name)
  return list.customerListLine(match, 'store', name, loadDay)
}

test('list:6 folded names match exactly in the selected column', () => {
  assert.equal(typeof list.exactListMatch, 'function', 'list:6 no exact match for a folded statement name')
  const line = lineFor([entry()], 'Sample  12')
  assert.equal(line.company, 'Invented Studio')
  for (const value of ['お客様の表', 'Ｓａｍｐｌｅ　１２', loadDay, inventedNumber, '店舗名がお客様の表の明細名と一致']) {
    assert.ok(line.text.includes(value), value)
  }
  assert.equal(lineFor([entry()], 'Sample 12 further').company, undefined)
  assert.equal(lineFor([entry({ column: '楽天銀行' })]).company, undefined)
})

test('list:8 equivalent rows choose the first spelling and conflicting rows give only the count', () => {
  assert.equal(typeof list.indexCustomerListRows, 'function', 'list:8 no rule for equally named rows')
  const later = changes => entry({ sourceRow: 5, company: 'Invented Studio Alternate', ...changes })
  assert.equal(lineFor([later(), entry()]).company, 'Invented Studio')
  assert.equal(lineFor([later({ number: '', company: 'ＩＮＶＥＮＴＥＤ　ＳＴＵＤＩＯ' }), entry({ number: '' })]).company, 'Invented Studio')
  for (const pair of [[entry(), later({ number: 'T4000000000013' })], [entry(), later({ number: '' })],
    [entry(), later({ status: '無' })], [entry({ number: '' }), later({ number: '' })],
    [entry({ number: '' }), later({ number: '', company: 'Invented Studio', status: '無' })]]) {
    const line = lineFor(pair)
    assert.equal(line.company, undefined)
    assert.ok(line.text.includes('お客様の表に同じ明細名が 2 行あり、内容が異なります'))
  }
  assert.ok(lineFor([]).text.includes('お客様の表にこの明細名はありません'))
})

test('list:14 only a business seller supplies its store name for a list line', () => {
  assert.equal(typeof parties.sellerBusinessKind, 'function', 'list:14 no business ruling for a store-name read')
  const values = { merchant: 'Sample 12' }
  const order = { values, extra: { 'ファイルの種類': 'オークション送金リスト', '出品者区分': 'STORE' } }
  const auction = 'https://auctions.yahoo.co.jp/jp/auction/Invented12'
  const privateItem = 'https://jp.mercari.com/item/invented'
  const other = 'https://invented.example.invalid/item'
  for (const [record, address, site, page, expected] of [
    [order, auction, null, null, 'business'], [{ values }, auction, null, { state: 'store' }, 'business'],
    [{ values }, auction, null, { state: 'private' }, 'private'], [{ values }, auction, null, { state: 'unreadable' }, 'unsettled'],
    [order, privateItem, {}, null, 'private'], [order, 'https://jp.mercari.com/shops/product/invented', null, null, 'business'],
    [order, other, { state: 'ready', kind: '自社販売' }, null, 'business'],
    [order, other, { state: 'ready', kind: '出店者が販売' }, null, 'business'],
    [order, other, { kind: '出店者が販売', correction: { kind: '個人が出品' } }, null, 'private'],
    [order, other, { kind: '出店者と個人' }, null, 'unsettled'], [order, other, { state: 'failed' }, null, 'unsettled'],
    [order, other, null, null, 'unsettled']
  ]) assert.equal(parties.sellerBusinessKind(record, address, site, page), expected)
  const storeName = address => list.orderStoreName(order, [parties.sellerBusinessKind(order, address)])
  assert.equal(lineFor([entry()], storeName(auction)).company, 'Invented Studio')
  assert.equal(parties.sellerBlock(order, privateItem, {}).status, '個人の出品')
  assert.equal(lineFor([entry()], storeName(privateItem)).company, undefined)
})

test('list:17 status and invalid registration sentences keep the sheet’s own meaning', () => {
  assert.equal(typeof list.customerListLine, 'function', 'list:17 no customer list status sentence')
  for (const [changes, sentence] of [
    [{ status: '無', number: '' }, '適格請求書発行事業者の登録なし（無）'],
    [{ status: '対象外', number: '' }, '対象外'], [{ number: '' }, '登録番号の記載なし'],
    [{ number: 'T5000000000011', invalidNumber: true }, '登録番号の形式が正しくありません']
  ]) {
    const line = lineFor([entry(changes)])
    assert.equal(line.company, 'Invented Studio')
    assert.ok(line.text.includes(sentence))
    if (changes.invalidNumber) assert.ok(line.text.includes(changes.number))
  }
})

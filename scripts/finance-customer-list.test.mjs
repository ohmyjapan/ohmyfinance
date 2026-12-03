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

// Build the ordinary blocks first, including the correction identity carried by
// the service. Give even private sellers a matching statement to test precedence.
function standingExample({ site = { state: 'ready', kind: '出店者が販売' },
  seller = { state: 'failed', failure: 'timed_out' }, address = 'https://fictional.example.invalid/item',
  saved = {}, count = 1, changes = {}, source = 'store', prefix = false, pages = new Map(), delivery = false } = {}) {
  const order = { values: { merchantUrl: address, merchant: 'Sample 12', purchaseDate: loadDay, ...saved } }
  const original = { website: { ...parties.websiteBlock(address, site, loadDay), lookupKey: 'site', revision: 3 },
    sellers: Array.from({ length: count }, () => ({ ...parties.sellerBlock(order, address, site, seller),
      lookupKey: 'seller', revision: 4, address, identity: address })) }
  const line = { ...lineFor([entry(changes)]), source, ...(prefix ? { prefix: true } : {}) }
  const context = { business: parties.sellerBusinessKind(order, address, site),
    own: parties.sellerTarget(order, address, site).kind === 'own', site, seller, mainSite: site }
  const before = structuredClone(original)
  const lines = delivery ? [line, { ...line, name: new URL(address).hostname, source: 'delivery' }] : [line]
  const answer = list.applyListStanding(original, { day: loadDay, lines }, context, loadDay, pages)
  assert.deepEqual(original, before)
  assert.ok(answer.customerList.text.includes(line.company))
  return { answer, before }
}

test('list:15 only an exact, eligible list company stands in the existing block', () => {
  assert.equal(typeof list.applyListStanding, 'function', 'list:15 no standing rule for the seller block')
  for (const source of ['store', 'confirmed']) {
    const { answer, before } = standingExample({ source })
    const block = answer.sellers[0]
    assert.equal(block.company, 'Invented Studio')
    assert.equal(block.number, inventedNumber)
    assert.deepEqual([block.lookupKey, block.revision, block.identity, block.status],
      ['seller', 4, before.sellers[0].identity, before.sellers[0].status])
    assert.ok(block.notes.includes('お客様の表より'))
    assert.ok(block.shortText.includes('Invented Studio'))
    assert.ok(block.text.includes('お客様の表より'))
    assert.equal(block.registryLine, '国税庁公表サイトを確認中')
  }
  for (const example of [{ count: 2 }, { saved: { supplierName: 'Invented stored company' } },
    { saved: { invoiceNumber: inventedNumber } }, { seller: { correction: { business: true } } },
    { seller: { correction: { company: 'Invented correction' } } }, { site: { state: 'queued' } },
    { site: { state: 'ready', kind: '出店者と個人' } }, { seller: { shown: { state: 'private' } } },
    { address: 'https://jp.mercari.com/item/invented-private', source: 'confirmed' },
    { source: 'fit' }, { source: 'confirmed', prefix: true },
    { changes: { invalidNumber: true, number: 'T5000000000011' } }]) {
    const { answer, before } = standingExample(example)
    const label = example.address ? 'list:15 private seller replaced' : example.source === 'fit' ? 'list:15 fit stood as seller' : JSON.stringify(example)
    assert.deepEqual(answer.sellers, before.sellers, label)
  }
  for (const [number, expected] of [[inventedNumber, '調査結果と同じ登録番号です'],
    ['T4000000000013', '調査結果と登録番号が異なります'], ['', '']]) {
    const { answer, before } = standingExample({ seller: { shown: { state: 'found', company: 'Another spelling', number } } })
    assert.deepEqual(answer.sellers, before.sellers)
    for (const phrase of ['調査結果と同じ登録番号です', '調査結果と登録番号が異なります']) {
      assert.equal(answer.customerList.text.includes(phrase), expected === phrase)
    }
  }
  const own = { state: 'ready', kind: '自社販売' }
  assert.equal(standingExample({ site: own }).answer.sellers[0].company, 'Invented Studio')
  const corrected = standingExample({ site: { ...own, correction: { kind: '自社販売' } } })
  assert.deepEqual(corrected.answer.sellers, corrected.before.sellers)
  for (const [status, message] of [['無', 'お客様の表では適格請求書発行事業者の登録なし'],
    ['T', 'お客様の表に登録番号の記載なし']]) {
    assert.equal(standingExample({ changes: { number: '', status } }).answer.sellers[0].registryLine, message)
  }
  const delivery = standingExample({ source: 'delivery', site: { state: 'failed' } })
  assert.equal(delivery.answer.website.company, 'Invented Studio')
  assert.equal(delivery.answer.website.status, delivery.before.website.status)
  assert.deepEqual(delivery.answer.sellers, delivery.before.sellers)
  const waitingSite = standingExample({ site: null, address: 'https://jp.mercari.com/shops/product/invented',
    seller: { shown: { state: 'found', company: 'Invented lookup result' } } })
  assert.deepEqual(waitingSite.answer.sellers, waitingSite.before.sellers, 'list:15 keep a found seller while the site row is missing')
})

test('list:16 the marketplace company stays on the list line for a separate seller', () => {
  assert.equal(typeof list.applyListStanding, 'function', 'list:16 no website-company comparison')
  for (const shown of [{ company: 'Invented Marketplace', number: inventedNumber },
    { company: 'ＩＮＶＥＮＴＥＤ　ＳＴＵＤＩＯ', number: '' }]) {
    const { answer, before } = standingExample({ site: { state: 'ready', kind: '出店者が販売', shown: { state: 'found', ...shown } } })
    assert.deepEqual(answer.sellers, before.sellers)
    assert.ok(answer.customerList.text.includes('サイト運営会社と同じです'))
  }
  const delivered = standingExample({ delivery: true })
  assert.equal(delivered.answer.website.company, 'Invented Studio')
  assert.deepEqual(delivered.answer.sellers, delivered.before.sellers, 'list:16 the delivery host identifies the operator too')
  assert.ok(delivered.answer.customerList.lines[0].text.includes('サイト運営会社と同じです'))
})

const fitLabel = 'Invented paired label', fitCard = 'invented-card'
const baseOrder = { id: 'p', values: { amount: '124', purchaseDate: '2032-02-28', orderId: 'invented-auction' },
  extra: { 決済方法: fitLabel, ファイルの種類: 'オークション送金リスト' } }
const expense = { key: 'invented-expense', line: 2, kind: 'expense', purchaseDate: '2032-02-29', amount: 124, description: 'Sample 12' }
const importWith = (...rows) => ({ accountId: fitCard, period: { start: '2032-02-01', end: '2032-04-01' }, rows })
function fitCases(orders = [baseOrder], batches = [importWith(expense)], pairs = new Map([[fitLabel, fitCard]]), paid = [], claimed = []) {
  assert.equal(typeof list.chooseOrderFits, 'function', 'list:10 no rule for finding one eligible line for one order')
  return list.chooseOrderFits(orders, pairs, batches, new Set(paid), new Set(claimed))
}

test('list:10 one free expense matches one live order on its day or the next', () => {
  const key = 'card:' + fitCard + ':' + expense.key
  const answer = fitCases().get('p')
  assert.deepEqual([answer.state, answer.paymentKey, answer.name, answer.date, answer.amount], ['one', key, 'Sample 12', '2032-02-29', 124])
  for (const purchaseDate of ['2032-02-27', '2032-03-01']) {
    assert.equal(fitCases(undefined, [importWith({ ...expense, purchaseDate })]).get('p').state, 'none')
  }
  assert.equal(fitCases(undefined, [importWith(expense), importWith(expense)]).get('p').state, 'one')
  const extra = { ...expense, key: 'second', line: 3, purchaseDate: '2032-02-28' }
  assert.equal(fitCases(undefined, [importWith(expense, extra)]).get('p').state, 'several')
  const competing = { ...baseOrder, id: 'second', values: { ...baseOrder.values, purchaseDate: expense.purchaseDate } }
  for (const fit of fitCases([baseOrder, competing]).values()) assert.equal(fit.state, 'several')
  assert.equal(fitCases([baseOrder, { ...competing, archived: true }]).get('p').state, 'one')
  assert.equal(fitCases([{ ...baseOrder, archived: true }]).size, 0)
  assert.equal(fitCases(undefined, undefined, undefined, ['p']).size, 0)
  assert.equal(fitCases(undefined, undefined, undefined, [], [key]).get('p').state, 'none')
  assert.equal(fitCases(undefined, [importWith({ ...expense, kind: 'repayment' })]).get('p').state, 'none')
  assert.equal(fitCases(undefined, [{ ...importWith(expense), sourceStatus: 'pending' }]).get('p').state, 'waiting')
})

test('list:10 a billed forecast fits by statement values under the original payment key', () => {
  const forecastRow = { ...expense, key: 'forecast-key', line: 5, purchaseDate: '2032-02-01', amount: 84, description: 'Invented forecast' }
  const forecast = { ...importWith(forecastRow, { ...expense, key: 'still-unbilled', line: 6 }),
    _id: 'a'.repeat(24), hash: 'b'.repeat(64), sourceStatus: 'pending' }
  const statement = { ...importWith(expense), _id: 'c'.repeat(24), hash: 'd'.repeat(64) }
  statement.sourceReferences = { version: 4, sourceHash: statement.hash, groups: [{
    match: 'pending_resolution', state: 'existing_import', fingerprint: 'resolution:' + forecast._id + ':5',
    lines: [expense.line], targets: [{ importId: forecast._id, sourceHash: forecast.hash, lines: [forecastRow.line] }]
  }] }
  const key = 'card:' + fitCard + ':' + forecastRow.key
  const fit = fitCases(undefined, [statement, forecast]).get('p')
  assert.deepEqual([fit.state, fit.paymentKey, fit.name, fit.date, fit.amount],
    ['one', key, expense.description, expense.purchaseDate, expense.amount], 'list:10 billed forecast must fit with statement values')
  assert.equal(fitCases(undefined, [statement, forecast], undefined, [], [key]).get('p').state, 'none')
  const other = importWith({ ...expense, key: 'other-billed-line' })
  assert.equal(fitCases(undefined, [other, statement, forecast]).get('p').state, 'several')
})

test('list:11 only the named, paired card supplies a fit', () => {
  assert.equal(fitCases(undefined, undefined, new Map()).size, 0)
  assert.equal(fitCases(undefined, [{ ...importWith(expense), accountId: 'other' }]).get('p').state, 'waiting')
})

test('list:12 a closed period must contain the day and statements must reach 31 days past it', () => {
  const batch = (start, end) => ({ ...importWith(), period: { start, end } })
  const first = batch('2032-02-28', '2032-03-09')
  for (const [batches, state] of [
    [[], 'waiting'], [[first], 'waiting'], [[first, batch('2032-03-10', '2032-03-29')], 'waiting'],
    [[first, batch('2032-03-10', '2032-03-30')], 'none'],
    [[batch('2032-03-01', '2032-04-30')], 'waiting'],
    [[first, { ...batch('2032-03-10', '2032-04-30'), sourceStatus: 'pending' }], 'waiting']
  ]) assert.equal(fitCases(undefined, batches).get('p').state, state)
})

test('list:13 a paid-under auction inherits only its own file kind’s paying auction', () => {
  const child = { id: 'child', values: { amount: '', purchaseDate: baseOrder.values.purchaseDate },
    extra: { ファイルの種類: baseOrder.extra.ファイルの種類, まとめ払い先: baseOrder.values.orderId } }
  const other = { ...baseOrder, id: 'other', extra: { ファイルの種類: 'Invented other file kind' } }
  const fits = fitCases([child, other, baseOrder])
  assert.equal(fits.get('child').paymentKey, fits.get('p').paymentKey)
  assert.equal(fits.get('child').paidUnder, true)
  assert.equal(fitCases([child, other]).has('child'), false)
})

test('list:7 a statement can match its longest list name followed by a space', () => {
  const short = entry({ name: 'Sample', foldedName: 'sample', company: 'Invented short name' })
  const read = (name, rows = [entry(), short]) => list.orderCustomerList(list.indexCustomerListRows(rows), '', '', loadDay, [{ name, columns }]).lines[0]
  const prefix = read('Sample 12   next')
  assert.equal(prefix.company, 'Invented Studio', 'list:7 longest spaced prefix')
  assert.equal(prefix.prefix, true)
  assert.ok(prefix.text.includes('明細名の先頭が表の明細名と一致（未確認）'))
  assert.ok(prefix.shortText.includes('未確認'), 'list:7 mark a prefix unconfirmed on the compact order list')
  assert.ok(prefix.text.includes('Sample 12   next'), 'display the full payment snapshot')
  assert.equal(list.listPageNumber(prefix), '')
  assert.equal(read('Sample 12only', [entry()]).company, undefined, 'list:7 prefix without a space')
  assert.ok(read('Sample 12only', [entry()]).text.includes('お客様の表にこの明細名はありません'))
  assert.equal(read('Sample 12').prefix, undefined)
  assert.equal(list.orderCustomerList(list.indexCustomerListRows([entry()]), 'Sample 12 next', '', loadDay).lines[0].company, undefined)
})

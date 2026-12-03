// node --test scripts/finance-customer-list.test.mjs. Every value below is invented.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import XLSX from 'xlsx'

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

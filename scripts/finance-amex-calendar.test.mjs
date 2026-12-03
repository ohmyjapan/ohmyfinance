import test from 'node:test';
import assert from 'node:assert/strict';
import { amexPaymentDueDate, amexStatementTotal, isJapaneseBankHoliday, nextJapaneseBusinessDay, parseAmex } from '../shared/amex.mjs';

test('amexPaymentDueDate rolls forward over weekends and Japanese national holidays', () => {
  // 2026-10-10 is Saturday, 2026-10-11 is Sunday, 2026-10-12 is Sports Day (2nd Monday of Oct) -> 2026-10-13
  assert.deepEqual(amexPaymentDueDate('2026-09-18'), { statementMonth: '2026-10', dueDate: '2026-10-13' });
  // 2026-11-10 is Tuesday -> 2026-11-10
  assert.deepEqual(amexPaymentDueDate('2026-10-18'), { statementMonth: '2026-11', dueDate: '2026-11-10' });
  // 2026-12-10 is Thursday -> 2026-12-10 (both 18th and 22nd closing dates)
  assert.deepEqual(amexPaymentDueDate('2026-11-18'), { statementMonth: '2026-12', dueDate: '2026-12-10' });
  assert.deepEqual(amexPaymentDueDate('2026-11-22'), { statementMonth: '2026-12', dueDate: '2026-12-10' });
  // Year rollover: 2027-01-10 is Sunday, 2027-01-11 is Coming of Age Day (2nd Monday of Jan) -> 2027-01-12
  assert.deepEqual(amexPaymentDueDate('2026-12-18'), { statementMonth: '2027-01', dueDate: '2027-01-12' });
  // Substitute holiday chain: 2024-02-10 Sat, 2024-02-11 Sun (National Foundation Day), 2024-02-12 Mon (Substitute) -> 2024-02-13
  assert.deepEqual(amexPaymentDueDate('2024-01-18'), { statementMonth: '2024-02', dueDate: '2024-02-13' });
  assert.equal(isJapaneseBankHoliday('2026-10-12'), true);
  assert.equal(isJapaneseBankHoliday('2026-10-13'), false);
  assert.equal(nextJapaneseBusinessDay('2026-10-10'), '2026-10-13');
});

test('amexStatementTotal excludes prior-cycle repayment rows and includes credits/refunds', () => {
  const csv = [
    'ご利用日,データ処理日,ご利用内容,カード会員様名,会員番号 #,金額,海外通貨利用金額,換算レート',
    '2026/11/10,2026/11/10,前回分口座振替金額,EXAMPLE MEMBER,-12345,"-100,000",,',
    '2026/11/14,2026/11/16,サンプルストアA,EXAMPLE MEMBER,-12345,"12,000",,',
    '2026/11/14,2026/11/18,サンプルストアB,EXAMPLE MEMBER,-12345,"25,000",,',
    '2026/11/15,2026/11/18,ストア返金,EXAMPLE MEMBER,-12345,"-2,000",,',
  ].join('\n');
  const parsed = parseAmex(Buffer.from(csv, 'utf8'), ['12345', '12346']);
  assert.equal(parsed.rows[0].kind, 'repayment');
  assert.equal(parsed.rows[3].kind, 'credit_review');
  assert.equal(amexStatementTotal(parsed.rows), 35000);
});

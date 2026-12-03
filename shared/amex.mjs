import { createHash } from 'node:crypto';

export const PARSER_VERSION = 'amex-jp-1';
export const HEADERS = ['ご利用日', 'データ処理日', 'ご利用内容', 'カード会員様名', '会員番号 #', '金額', '海外通貨利用金額', '換算レート'];
export const MAX_BYTES = 5 * 1024 * 1024;
export const MAX_ROWS = 5000;
export const digest = value => createHash('sha256').update(value).digest('hex');

export function dateOnly(value) {
  const match = String(value).trim().match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  if (!match) throw new Error('日付の形式が正しくありません');
  const [, y, m, d] = match;
  const result = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  const date = new Date(`${result}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== result) throw new Error('存在しない日付です');
  return result;
}

export function parseAmount(value) {
  const text = String(value).trim();
  if (!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(text)) throw new Error('金額の形式が正しくありません');
  const clean = text.replace(/,/g, '');
  const [whole, fraction = ''] = clean.replace(/^[+-]/, '').split('.');
  const minor = (BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'))) * (clean.startsWith('-') ? -1n : 1n);
  if (minor > 100000000000000n || minor < -100000000000000n) throw new Error('金額が上限を超えています');
  return Number(minor) / 100;
}

// Strict CSV reader: preserve quoted commas/newlines, reject malformed input.
export function csvRows(text) {
  const rows = []; let row = [], field = '', quoted = false, closed = false;
  const finishField = () => { row.push(field); field = ''; closed = false; };
  const finishRow = () => { finishField(); if (row.some(value => value.trim())) rows.push(row); row = []; };
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else { quoted = false; closed = true; } }
      else field += char;
    } else if (char === '"') {
      if (field || closed) throw new Error('CSVの引用符が正しくありません');
      quoted = true;
    } else if (char === ',') finishField();
    else if (char === '\n' || char === '\r') { if (char === '\r' && text[i + 1] === '\n') i++; finishRow(); }
    else { if (closed && !/\s/.test(char)) throw new Error('CSVの引用符の後に不正な文字があります'); if (!closed) field += char; }
    if (rows.length > MAX_ROWS + 1 || field.length > 20000) throw new Error('ファイルを月ごとに分割してください');
  }
  if (quoted) throw new Error('CSVの引用符が閉じられていません');
  if (row.length || field || closed) finishRow();
  return rows;
}

export function parseAmex(bytes, cardIdentifiers) {
  if (!bytes.length || bytes.length > MAX_BYTES) throw new Error('CSVは5MB以下にしてください');
  let text, encoding = 'utf-8';
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { encoding = 'shift_jis'; text = new TextDecoder('shift_jis', { fatal: true }).decode(bytes); }
  const table = csvRows(text.replace(/^\uFEFF/, ''));
  const headers = table.shift();
  if (!headers || headers.length !== HEADERS.length || headers.some((h, i) => h.trim() !== HEADERS[i])) throw new Error('対応するAmex日本のCSVではありません。列構成を確認してください');
  if (!table.length || table.length > MAX_ROWS) throw new Error('CSVの行数は1〜5000行にしてください');
  const allowed = new Set(cardIdentifiers);
  const occurrences = new Map();
  const rows = table.map((cells, index) => {
    try {
      if (cells.length !== HEADERS.length) throw new Error('列数が一致しません');
      const raw = Object.fromEntries(HEADERS.map((h, i) => [h, cells[i]]));
      // Amex exports the displayed suffix as "-12345". Keep it verbatim in raw.
      const cardIdentifier = cells[4].trim().replace(/^-/, '');
      if (!/^\d{5}$/.test(cardIdentifier) || !allowed.has(cardIdentifier)) throw new Error('この口座に登録されていないカードです');
      const description = cells[2].trim();
      if (!description || description.length > 2000 || cells[3].length > 300) throw new Error('ご利用内容または会員名を確認してください');
      const amount = parseAmount(cells[5]);
      const kind = amount > 0 ? 'expense' : description === '前回分口座振替金額' && amount < 0 ? 'repayment' : 'credit_review';
      const normalized = { purchaseDate: dateOnly(cells[0]), processingDate: dateOnly(cells[1]), description, cardholder: cells[3].trim(), cardIdentifier, amount, currency: 'JPY', foreignAmount: cells[6].trim(), exchangeRate: cells[7].trim(), kind };
      const fingerprint = digest(JSON.stringify([normalized.purchaseDate, normalized.processingDate, cardIdentifier, description.normalize('NFC'), amount, normalized.foreignAmount, normalized.exchangeRate]));
      const occurrence = (occurrences.get(fingerprint) || 0) + 1; occurrences.set(fingerprint, occurrence);
      return { line: index + 2, ...normalized, fingerprint, occurrence, key: `${fingerprint}:${occurrence}`, raw };
    } catch (error) { throw new Error(`${index + 2}行目: ${error.message}`); }
  });
  if (Buffer.byteLength(JSON.stringify(rows)) > 8 * 1024 * 1024) throw new Error('CSVを小さい期間に分割してください');
  return { parserVersion: PARSER_VERSION, encoding, sha256: digest(bytes), rows };
}

export function period(value) {
  if (!value || !['statement', 'recent', 'custom'].includes(value.kind)) throw new Error('対象期間を指定してください');
  const start = dateOnly(value.start), end = dateOnly(value.end);
  if (start > end || (Date.parse(end) - Date.parse(start)) / 86400000 > 370) throw new Error('対象期間が正しくありません');
  let fiscalPeriod;
  if (value.fiscalStart !== undefined || value.fiscalEnd !== undefined) {
    const fiscalStart = dateOnly(value.fiscalStart), fiscalEnd = dateOnly(value.fiscalEnd);
    if (value.kind !== 'custom' || fiscalStart > start || fiscalEnd < end || (Date.parse(fiscalEnd) - Date.parse(fiscalStart)) / 86400000 > 370) throw Error('会計年度と取得期間を確認してください');
    fiscalPeriod = { start: fiscalStart, end: fiscalEnd };
  }
  return { kind: value.kind, start, end, key: `${value.kind}:${start}:${end}`, ...(fiscalPeriod ? { fiscalPeriod } : {}) };
}

function nthWeekdayOfMonth(year, month, weekday, nth) {
  const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const offset = (weekday - first + 7) % 7;
  return 1 + offset + (nth - 1) * 7;
}

function vernalEquinoxDay(year) {
  return Math.floor(20.8431 + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4));
}

function autumnalEquinoxDay(year) {
  return Math.floor(23.2488 + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4));
}

function japaneseHolidaySet(year) {
  const pad = n => String(n).padStart(2, '0');
  const fmt = (m, d) => `${year}-${pad(m)}-${pad(d)}`;
  const base = new Set([
    fmt(1, 1),
    fmt(1, nthWeekdayOfMonth(year, 1, 1, 2)),
    fmt(2, 11),
    fmt(2, 23),
    fmt(3, vernalEquinoxDay(year)),
    fmt(4, 29),
    fmt(5, 3),
    fmt(5, 4),
    fmt(5, 5),
    fmt(7, nthWeekdayOfMonth(year, 7, 1, 3)),
    fmt(8, 11),
    fmt(9, nthWeekdayOfMonth(year, 9, 1, 3)),
    fmt(9, autumnalEquinoxDay(year)),
    fmt(10, nthWeekdayOfMonth(year, 10, 1, 2)),
    fmt(11, 3),
    fmt(11, 23),
  ]);
  const all = new Set(base);
  const addDays = (day, delta) => new Date(Date.parse(day + 'T00:00:00.000Z') + delta * 86400000).toISOString().slice(0, 10);
  // Substitute holidays (振替休日): when a national holiday falls on Sunday, the next non-holiday day is off.
  for (const day of [...base].sort()) {
    if (new Date(day + 'T00:00:00.000Z').getUTCDay() !== 0) continue;
    let next = addDays(day, 1);
    while (all.has(next)) next = addDays(next, 1);
    all.add(next);
  }
  // Citizen's holiday (国民の休日): a weekday sandwiched between two national holidays.
  for (const day of [...base]) {
    const mid = addDays(day, 1);
    const after = addDays(day, 2);
    if (!all.has(mid) && base.has(after)) all.add(mid);
  }
  // Japanese bank holidays around New Year (銀行休業日: Jan 2, Jan 3, Dec 31).
  all.add(fmt(1, 2));
  all.add(fmt(1, 3));
  all.add(fmt(12, 31));
  return all;
}

export function isJapaneseBankHoliday(day) {
  const normalized = dateOnly(day);
  const date = new Date(normalized + 'T00:00:00.000Z');
  const dow = date.getUTCDay();
  if (dow === 0 || dow === 6) return true;
  return japaneseHolidaySet(Number(normalized.slice(0, 4))).has(normalized);
}

export function nextJapaneseBusinessDay(day) {
  let current = dateOnly(day);
  for (let i = 0; i < 14; i++) {
    if (!isJapaneseBankHoliday(current)) return current;
    current = new Date(Date.parse(current + 'T00:00:00.000Z') + 86400000).toISOString().slice(0, 10);
  }
  return current;
}

/**
 * Amex Japan payment due date for a closed statement ending on `periodEnd` (YYYY-MM-DD):
 * the 10th of the following month, rolled forward to the next Japanese business day when
 * the 10th falls on a weekend or national/bank holiday.
 */
export function amexPaymentDueDate(periodEnd) {
  const end = dateOnly(periodEnd);
  const year = Number(end.slice(0, 4));
  const month = Number(end.slice(5, 7));
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const statementMonth = `${nextYear}-${String(nextMonth).padStart(2, '0')}`;
  const dueDate = nextJapaneseBusinessDay(`${statementMonth}-10`);
  return { statementMonth, dueDate };
}

/**
 * Total billed amount from a closed Amex Japan statement CSV: sum of all non-repayment rows
 * (expenses and credits/refunds), excluding prior-cycle bank transfers (`前回分口座振替金額`).
 */
export function amexStatementTotal(rows) {
  let minor = 0n;
  for (const row of rows || []) {
    if (row?.kind === 'repayment') continue;
    const amount = Number(row?.amount);
    if (!Number.isFinite(amount)) continue;
    minor += BigInt(Math.round(amount * 100));
  }
  return Number(minor) / 100;
}

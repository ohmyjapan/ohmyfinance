import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildIntakeAddress,
  parseIntakeRecipient,
  parseForeignAmount,
  normalizeReceiptFilename,
  isStrictBase64,
  dateDistanceDays
} from '../shared/receipt-intake.mjs';
import {
  validateDocumentExtraction,
  matchDocumentRecords,
  matchDocumentAcrossImports
} from '../shared/finance-document-evidence.mjs';

const makeUsdInvoice = ({
  merchant = 'Synthetic Cloud, PBC',
  date = '2026-11-29',
  dateQuote = 'Date of issue November 29, 2026',
  total = '220.00',
  currency = 'USD',
  taxRate = '10',
  invoiceNumber = 'T9999999999999'
} = {}) => {
  const fields = [
    { key: 'merchant', value: merchant, page: 1, quote: merchant },
    { key: 'date', value: date, page: 1, quote: dateQuote },
    { key: 'total', value: total, page: 1, quote: `Total $${total} ${currency}` },
    { key: 'currency', value: currency, page: 1, quote: `Total $${total} ${currency}` },
    { key: 'taxRate', value: taxRate, page: 1, quote: `JCT - Japan (${taxRate}%)` },
    ...(invoiceNumber ? [{ key: 'invoiceNumber', value: invoiceNumber, page: 1, quote: `Japan JCT: ${invoiceNumber}` }] : [])
  ];
  return {
    complete: true,
    pages: [{ page: 1, text: fields.map(f => f.quote).join('\n') }],
    records: [{ fields }]
  };
};

const ready = raw => ({ state: 'ready', ...validateDocumentExtraction(raw) });

test('per-card intake address builds and parses valid recipients and rejects malformed ones', () => {
  const token = 'a1b2c3d4e5f60718293a4b5c';
  const addr = buildIntakeAddress(token);
  assert.equal(addr, `rcpt-${token}@intake.ohmyfinance.jp`);
  assert.deepEqual(parseIntakeRecipient(`Card Receipts <${addr.toUpperCase()}>`), {
    token,
    domain: 'intake.ohmyfinance.jp',
    address: addr
  });
  assert.equal(parseIntakeRecipient('other@intake.ohmyfinance.jp'), null);
  assert.equal(parseIntakeRecipient('rcpt-short@intake.ohmyfinance.jp'), null);
  assert.equal(parseIntakeRecipient('rcpt-bad_char_1234567890@intake.ohmyfinance.jp'), null);
  assert.throws(() => buildIntakeAddress('short'));
  assert.throws(() => buildIntakeAddress(token, 'not a domain'));
});

test('parseForeignAmount handles spaced, compact, prefixed, and Japanese currencies without wildcarding unknown codes', () => {
  assert.deepEqual(parseForeignAmount('220.00 USD'), { amount: 220, currency: 'USD' });
  assert.deepEqual(parseForeignAmount('USD220.00'), { amount: 220, currency: 'USD' });
  assert.deepEqual(parseForeignAmount('220.00US$'), { amount: 220, currency: 'USD' });
  assert.deepEqual(parseForeignAmount('220.00ドル'), { amount: 220, currency: 'USD' });
  assert.deepEqual(parseForeignAmount('A$120.00'), { amount: 120, currency: 'AUD' });
  assert.deepEqual(parseForeignAmount('CA$85.50'), { amount: 85.5, currency: 'CAD' });
  assert.deepEqual(parseForeignAmount('$1,234.56'), { amount: 1234.56, currency: 'USD' });
  assert.deepEqual(parseForeignAmount('55.01 EUR'), { amount: 55.01, currency: 'EUR' });
  assert.deepEqual(parseForeignAmount('220.00 NZD'), { amount: 220, currency: 'NZD' });
  assert.deepEqual(parseForeignAmount('220.00'), { amount: 220, currency: null });
  assert.equal(parseForeignAmount(''), null);
  assert.equal(parseForeignAmount('0.00 USD'), null);
  assert.equal(parseForeignAmount('N/A'), null);
});

test('filename sanitization, strict base64, and date distance helpers handle edge cases', () => {
  assert.equal(normalizeReceiptFilename('../dir/Invoice-01.pdf\n'), '.._dir_Invoice-01.pdf');
  assert.equal(normalizeReceiptFilename('   '), 'receipt.pdf');
  assert.equal(isStrictBase64(Buffer.from('%PDF-1.4 test').toString('base64')), true);
  assert.equal(isStrictBase64(Buffer.from('%PDF-1.4 test').toString('base64') + '!'), false);
  assert.equal(isStrictBase64(''), false);
  assert.equal(dateDistanceDays('2026-11-29', '2026-11-30'), 1);
  assert.equal(dateDistanceDays('2026-11-29', '2026-12-01'), 2);
  assert.equal(dateDistanceDays('bad', '2026-11-29'), null);
});

test('validateDocumentExtraction accepts English dates including multi-date quotes and rejects mismatched dates', () => {
  const mdy = validateDocumentExtraction(makeUsdInvoice({ date: '2026-04-29', dateQuote: 'Date of issue April 29, 2026' }));
  assert.equal(mdy.records[0].fields.find(f => f.key === 'date').value, '2026-04-29');

  const dmy = validateDocumentExtraction(makeUsdInvoice({ date: '2026-11-29', dateQuote: 'Issued 29 Nov 2026' }));
  assert.equal(dmy.records[0].fields.find(f => f.key === 'date').value, '2026-11-29');

  const multi = validateDocumentExtraction(makeUsdInvoice({
    date: '2026-04-29',
    dateQuote: 'Due date May 29, 2026 | Date of issue April 29, 2026'
  }));
  assert.equal(multi.records[0].fields.find(f => f.key === 'date').value, '2026-04-29');

  assert.throws(() => validateDocumentExtraction(makeUsdInvoice({ date: '2026-04-30', dateQuote: 'Date of issue April 29, 2026' })));
});

test('matchDocumentRecords matches USD invoice via foreignAmount while blocking wildcard currencies, false merchant collisions, and distant processing dates', () => {
  const reading = ready(makeUsdInvoice({ merchant: 'Synthetic, PBC' }));
  const amexRow = {
    line: 14,
    kind: 'expense',
    description: 'SYNTHETIC* CLOUD SUB',
    purchaseDate: '2026-11-30', // +1 day JST vs US UTC Nov 29
    processingDate: '2026-12-01',
    amount: 35068,
    currency: 'JPY',
    foreignAmount: '220.00 USD',
    exchangeRate: '159.40'
  };
  const [res] = matchDocumentRecords(reading, [amexRow]);
  assert.equal(res.status, 'candidate');
  assert.equal(res.matches[0].exact, true);

  // Bare "220.00" (no currency) must stay review, NEVER exact candidate
  const [bare] = matchDocumentRecords(reading, [{ ...amexRow, foreignAmount: '220.00' }]);
  assert.equal(bare.status, 'review');

  // NZD or EUR must NOT match USD
  assert.equal(matchDocumentRecords(reading, [{ ...amexRow, foreignAmount: '220.00 NZD' }])[0].status, 'unmatched');
  assert.equal(matchDocumentRecords(reading, [{ ...amexRow, foreignAmount: '220.00 EUR' }])[0].status, 'unmatched');

  // Single shared generic/partial token must NOT become exact candidate
  const tokyoDoc = ready(makeUsdInvoice({ merchant: 'Tokyo Marine' }));
  assert.equal(matchDocumentRecords(tokyoDoc, [{ ...amexRow, description: 'TOKYO MIDTOWN' }])[0].status, 'review');

  const appleDoc = ready(makeUsdInvoice({ merchant: 'Apple Music' }));
  assert.equal(matchDocumentRecords(appleDoc, [{ ...amexRow, description: 'APPLE BANK' }])[0].status, 'review');

  const jpAirDoc = ready(makeUsdInvoice({ merchant: 'Japan Synthetic Airlines' }));
  assert.equal(matchDocumentRecords(jpAirDoc, [{ ...amexRow, description: 'AMAZON JAPAN MKTPLACE' }])[0].status, 'review');

  // Distant purchase processed on invoice date must NOT become exact candidate
  const julDoc = ready(makeUsdInvoice({ merchant: 'Synthetic, PBC', date: '2026-07-03', dateQuote: 'July 3, 2026' }));
  const distantRow = { ...amexRow, purchaseDate: '2026-06-15', processingDate: '2026-07-03' };
  assert.equal(matchDocumentRecords(julDoc, [distantRow])[0].status, 'review');
});

test('matchDocumentAcrossImports resolves the right monthly statement and flags duplicates as ambiguous', () => {
  const reading = ready(makeUsdInvoice({ date: '2026-10-29', dateQuote: 'October 29, 2026' }));
  const imports = [
    {
      importId: 'imp-sep',
      rows: [{ line: 5, kind: 'expense', description: 'SYNTHETIC* CLOUD SUB', purchaseDate: '2026-09-29', amount: 34500, currency: 'JPY', foreignAmount: '220.00 USD' }]
    },
    {
      importId: 'imp-oct',
      rows: [{ line: 8, kind: 'expense', description: 'SYNTHETIC* CLOUD SUB', purchaseDate: '2026-10-29', amount: 34800, currency: 'JPY', foreignAmount: '220.00 USD' }]
    },
    {
      importId: 'imp-nov',
      rows: [{ line: 12, kind: 'expense', description: 'SYNTHETIC* CLOUD SUB', purchaseDate: '2026-11-29', amount: 35100, currency: 'JPY', foreignAmount: '220.00 USD' }]
    }
  ];

  const [res] = matchDocumentAcrossImports(reading, imports);
  assert.equal(res.status, 'candidate');
  assert.equal(res.matches.length, 1);
  assert.equal(res.matches[0].importId, 'imp-oct');
  assert.equal(res.matches[0].line, 8);

  const [amb] = matchDocumentAcrossImports(reading, [
    imports[1],
    { importId: 'imp-oct-dup', rows: [{ ...imports[1].rows[0], line: 9 }] }
  ]);
  assert.equal(amb.status, 'ambiguous');
});

test('documentCycle falls back to /api/receipt-intake/worker/ when no manual document job is queued', async () => {
  const { createHash } = await import('node:crypto');
  const { documentCycle } = await import('../teaching-worker/document-worker.mjs');
  const bytes = Buffer.from('%PDF-1.4 synthetic inbox bytes');
  const hash = createHash('sha256').update(bytes).digest('hex');
  const job = { id: 'b'.repeat(24), lease: 'inbox-lease', hash, size: bytes.length, mimeType: 'application/pdf' };
  const calls = [];
  const worker = {
    origin: 'http://127.0.0.1:8080',
    config: { token: 'synthetic' },
    log() {},
    async api() {},
    async request(url, options) {
      calls.push({ url, options });
      if (url.endsWith('/api/finance-documents/worker/claim')) return Response.json({ job: null });
      if (url.endsWith('/api/receipt-intake/worker/claim')) return Response.json({ job });
      if (url.includes('/api/receipt-intake/worker/' + job.id + '/file?')) return new Response(bytes);
      return Response.json({ success: true });
    }
  };
  const ran = await documentCycle(worker, async () => validateDocumentExtraction(makeUsdInvoice()));
  assert.equal(ran, true);
  assert.ok(calls.some(c => c.url.endsWith('/api/receipt-intake/worker/claim')));
  assert.ok(calls.some(c => c.url.endsWith('/api/receipt-intake/worker/' + job.id + '/result')));
});

test('vendor alias matches Anthropic PBC to CLAUDE.AI SUBSCRIPTION and refund PDFs match only credit_review rows', () => {
  const doc = ready(makeUsdInvoice({ merchant: 'Anthropic, PBC', date: '2026-03-29', dateQuote: 'March 29, 2026', total: '200.00' }));
  const claudeRow = {
    line: 4,
    kind: 'expense',
    description: 'CLAUDE.AI SUBSCRIPTION',
    purchaseDate: '2026-03-29',
    amount: 33165,
    currency: 'JPY',
    foreignAmount: '200.00 USD'
  };
  assert.equal(matchDocumentRecords(doc, [claudeRow])[0].status, 'candidate');

  // Refund PDF matches credit_review negative row and ignores expense rows
  const refundDoc = ready(makeUsdInvoice({ merchant: 'Anthropic, PBC', date: '2026-07-05', dateQuote: 'July 5, 2026', total: '220.00' }));
  const rows = [
    { line: 2, kind: 'expense', description: 'ANTHROPIC* CLAUDE SUB', purchaseDate: '2026-07-05', amount: 35000, currency: 'JPY', foreignAmount: '220.00 USD' },
    { line: 3, kind: 'credit_review', description: 'ANTHROPIC* CLAUDE SUB', purchaseDate: '2026-07-05', amount: -35000, currency: 'JPY', foreignAmount: '-220.00 USD' }
  ];
  const [res] = matchDocumentRecords(refundDoc, rows, {}, { isRefund: true });
  assert.equal(res.status, 'candidate');
  assert.equal(res.matches.length, 1);
  assert.equal(res.matches[0].line, 3);
});

test('validateDocumentExtraction accepts bare $ as USD while rejecting A$/CA$ as USD', () => {
  const ok = validateDocumentExtraction({
    complete: true,
    pages: [{ page: 1, text: 'Heroku\nNovember 1, 2026\nTotal $14.00' }],
    records: [{
      fields: [
        { key: 'merchant', value: 'Heroku', page: 1, quote: 'Heroku' },
        { key: 'date', value: '2026-11-01', page: 1, quote: 'November 1, 2026' },
        { key: 'total', value: '14.00', page: 1, quote: 'Total $14.00' },
        { key: 'currency', value: 'USD', page: 1, quote: 'Total $14.00' }
      ]
    }]
  });
  assert.equal(ok.records[0].fields.find(f => f.key === 'currency').value, 'USD');

  assert.throws(() => validateDocumentExtraction({
    complete: true,
    pages: [{ page: 1, text: 'Vendor\nNovember 1, 2026\nTotal A$14.00' }],
    records: [{
      fields: [
        { key: 'currency', value: 'USD', page: 1, quote: 'Total A$14.00' }
      ]
    }]
  }));
});

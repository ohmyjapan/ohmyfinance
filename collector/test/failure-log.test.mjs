import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { recordJobFailure, sanitizeFailureReason } from '../failure-log.mjs';

test('sanitizeFailureReason strips URLs, emails, newlines and caps length', () => {
  const raw = 'Login failed at https://global.americanexpress.com/login?token=abc for user@example.com\nnext line\tmore';
  const cleaned = sanitizeFailureReason(raw);
  assert.equal(cleaned.includes('https://'), false);
  assert.equal(cleaned.includes('user@example.com'), false);
  assert.equal(cleaned.includes('\n'), false);
  assert.equal(cleaned, 'Login failed at [url] for [email] next line more');
  assert.equal(sanitizeFailureReason('x'.repeat(500)).length, 200);
});

test('recordJobFailure appends sanitized JSONL entries without overwriting prior failures', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'omf-fail-log-'));
  try {
    await recordJobFailure(dir, { kind: 'card', provider: 'amex', accountName: 'Amex 1008', jobId: 'job-1', reason: 'OTP timeout for test@example.com' });
    await recordJobFailure(dir, { kind: 'card', provider: 'amex', accountName: 'Amex 1008', jobId: 'job-2', reason: 'Page failed at https://example.com/path' });
    const lines = (await readFile(path.join(dir, 'job-failures.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].accountName, 'Amex 1008');
    assert.equal(lines[0].jobId, 'job-1');
    assert.equal(lines[0].reason, 'OTP timeout for [email]');
    assert.equal(lines[1].jobId, 'job-2');
    assert.equal(lines[1].reason, 'Page failed at [url]');
    assert.ok(Date.parse(lines[0].at) > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

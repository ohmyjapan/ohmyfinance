import path from 'node:path';
import { appendFile, mkdir } from 'node:fs/promises';

export function sanitizeFailureReason(value) {
  const clean = String(value || 'Unknown error')
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[email]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return clean.slice(0, 200) || 'Unknown error';
}

export async function recordJobFailure(dir, entry) {
  try {
    await mkdir(dir, { recursive: true });
    const line = JSON.stringify({
      at: new Date().toISOString(),
      kind: entry.kind || 'unknown',
      provider: entry.provider || null,
      accountName: String(entry.accountName || '').slice(0, 120),
      jobId: entry.jobId ? String(entry.jobId).slice(0, 80) : null,
      reason: sanitizeFailureReason(entry.reason)
    }) + '\n';
    await appendFile(path.join(dir, 'job-failures.jsonl'), line, { encoding: 'utf8', mode: 0o600 });
  } catch {}
}

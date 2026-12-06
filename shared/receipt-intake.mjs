// shared/receipt-intake.mjs — Pure, browser-safe helpers for per-card receipt forwarding addresses
// and foreign-currency statement matching. No node built-ins, no network, no clock.

export const RECEIPT_INTAKE_DOMAIN_DEFAULT = 'intake.ohmyfinance.jp';
export const RECEIPT_INTAKE_PREFIX = 'rcpt-';

const TOKEN_PATTERN = /^[a-z0-9]{16,64}$/;
const HOST_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const CURRENCY_CODES = new Set(['USD', 'EUR', 'GBP', 'KRW', 'CNY', 'JPY', 'AUD', 'CAD', 'CHF', 'SGD', 'HKD', 'TWD']);
const PREFIXED_SYMBOLS = [
  ['US$', 'USD'], ['AU$', 'AUD'], ['CA$', 'CAD'], ['HK$', 'HKD'], ['NT$', 'TWD'], ['NZ$', 'NZD'],
  ['A$', 'AUD'], ['C$', 'CAD'], ['S$', 'SGD']
];
const SINGLE_SYMBOLS = [
  ['$', 'USD'], ['€', 'EUR'], ['£', 'GBP'], ['₩', 'KRW'], ['¥', 'JPY'], ['￥', 'JPY']
];
const JP_CURRENCY_WORDS = [
  ['米ドル', 'USD'], ['ドル', 'USD'], ['ユーロ', 'EUR'], ['ポンド', 'GBP'], ['ウォン', 'KRW']
];

export function normalizeIntakeDomain(domain) {
  const value = String(domain || RECEIPT_INTAKE_DOMAIN_DEFAULT).trim().toLowerCase();
  if (!HOST_PATTERN.test(value)) throw new Error('Invalid receipt intake domain');
  return value;
}

export function buildIntakeAddress(token, domain = RECEIPT_INTAKE_DOMAIN_DEFAULT) {
  const cleanToken = String(token || '').trim().toLowerCase();
  if (!TOKEN_PATTERN.test(cleanToken)) throw new Error('Invalid receipt intake token');
  return `${RECEIPT_INTAKE_PREFIX}${cleanToken}@${normalizeIntakeDomain(domain)}`;
}

export function parseIntakeRecipient(recipient) {
  const raw = String(recipient || '').trim();
  if (!raw || raw.length > 320) return null;
  const angle = raw.match(/<([^<>\s]+@[^<>\s]+)>/);
  const address = (angle ? angle[1] : raw).trim().toLowerCase();
  const at = address.lastIndexOf('@');
  if (at <= 0) return null;
  const local = address.slice(0, at);
  const domain = address.slice(at + 1);
  if (!HOST_PATTERN.test(domain) || !local.startsWith(RECEIPT_INTAKE_PREFIX)) return null;
  const token = local.slice(RECEIPT_INTAKE_PREFIX.length);
  if (!TOKEN_PATTERN.test(token)) return null;
  return { token, domain, address };
}

export function normalizeReceiptFilename(name) {
  const cleaned = String(name || '')
    .normalize('NFKC')
    .trim()
    .replace(/[\x00-\x1f\\/:"*?<>|]/g, '_')
    .slice(0, 200);
  return cleaned || 'receipt.pdf';
}

export function isStrictBase64(value) {
  if (typeof value !== 'string') return false;
  const compact = value.replace(/\s+/g, '');
  if (!compact.length || compact.length % 4 !== 0) return false;
  return /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(compact);
}

/**
 * Parse card CSV foreign-currency strings such as "220.00 USD", "USD220.00", "220.00US$",
 * "$220.00", "1,234.56 EUR", "220.00ドル", or bare "220.00".
 * Preserves unknown 3-letter codes (e.g. "NZD") so they never act as wildcards.
 */
export function parseForeignAmount(raw, { allowNegative = false } = {}) {
  const text = String(raw || '').normalize('NFKC').trim();
  if (!text) return null;

  const stripped = text.replace(/(?<=\d),(?=\d{3}(?:\D|$))/g, '');
  const nums = stripped.match(/-?\d+(?:\.\d+)?/g);
  if (!nums || nums.length !== 1) return null;
  const amount = Number(nums[0]);
  if (!Number.isFinite(amount) || Math.abs(amount) > 1e12) return null;
  if (!allowNegative && amount <= 0) return null;
  if (allowNegative && amount === 0) return null;

  const withoutNum = stripped.replace(nums[0], ' ').trim();
  const upper = withoutNum.toUpperCase();
  let currency = null;

  // 1. Check prefixed currency symbols first (US$, AU$, A$, CA$, etc.)
  for (const [sym, code] of PREFIXED_SYMBOLS) {
    if (upper.includes(sym)) {
      currency = code;
      break;
    }
  }
  // 2. Check ISO 3-letter codes (including compact forms like USD220.00 -> "USD")
  if (!currency) {
    const tokens = upper.match(/[A-Z]{3}/g) || [];
    const known = tokens.find(t => CURRENCY_CODES.has(t));
    if (known) currency = known;
    else if (tokens.length === 1) currency = tokens[0]; // preserve unknown code like NZD
  }
  // 3. Check Japanese currency words
  if (!currency) {
    for (const [word, code] of JP_CURRENCY_WORDS) {
      if (withoutNum.includes(word)) {
        currency = code;
        break;
      }
    }
  }
  // 4. Check single currency symbols ($, €, £, ₩, ¥)
  if (!currency) {
    for (const [sym, code] of SINGLE_SYMBOLS) {
      if (withoutNum.includes(sym)) {
        currency = code;
        break;
      }
    }
  }

  return { amount, currency };
}

export function dateDistanceDays(dateA, dateB) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateA || '')) || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateB || ''))) return null;
  const a = Date.parse(`${dateA}T00:00:00.000Z`);
  const b = Date.parse(`${dateB}T00:00:00.000Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round(Math.abs(a - b) / 86400000);
}

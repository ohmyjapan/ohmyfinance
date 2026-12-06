export const RECEIPT_INTAKE_DOMAIN_DEFAULT: string
export const RECEIPT_INTAKE_PREFIX: string
export function normalizeIntakeDomain(domain?: string): string
export function buildIntakeAddress(token: string, domain?: string): string
export function parseIntakeRecipient(recipient: unknown): { token: string; domain: string; address: string } | null
export function normalizeReceiptFilename(name: unknown): string
export function isStrictBase64(value: unknown): boolean
export function parseForeignAmount(raw: unknown, options?: { allowNegative?: boolean }): { amount: number; currency: string | null } | null
export function dateDistanceDays(dateA: unknown, dateB: unknown): number | null

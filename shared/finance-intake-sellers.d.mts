import type { IntakeExtra, IntakeValues } from './finance-intake.mjs'

export type WebsiteKind = '自社販売' | '出店者が販売' | '個人が出品' | '出店者と個人'
type SellerKind = '事業者' | '個人' | '特定できない'
type Order = { values?: Partial<IntakeValues>, extra?: IntakeExtra }
type Identity = { company?: string, number?: string }
type TaxReading = { state: 'registered', number: string, name: string, registered: string, updated: string,
  expired?: string, cancelled?: string } | { state: 'absent' | 'unrecognised', number?: string }
type TaxPage = (TaxReading & { number: string, day: string, url: string }) | { state: 'unread', number: string }
export interface LookupDisplay extends Identity {
  state: 'found' | 'no-company' | 'private' | 'unidentified' | 'failed'
  day?: string
  failure?: string
  shopName?: string
  sources?: string[]
  notes?: string[]
}
export interface DisplayRow {
  taxPage?: TaxPage
  state?: string
  failure?: string
  retryStopped?: boolean
  retries?: number
  shown?: LookupDisplay
  kind?: string
  correction?: Identity & { day?: string, at?: Date, private?: boolean, business?: boolean, reread?: boolean, kind?: string }
  finishedAt?: Date
  taxJobNumber?: string
  siteRetried?: boolean
  // Set by withKnown on a row that stands for an entry of the store of known numbers.
  known?: { pool: KnownPool, day?: string, own: boolean }
}
export type KnownPool = 'confirmed' | 'list'
export interface KnownEntry extends Identity {
  pool: KnownPool
  kind?: string
  sources?: string[]
  day?: string
  own?: boolean
  taxPage?: TaxPage
}
export interface OrderPartyBlock extends Identity {
  // Present only on a block answered from the store of known numbers.
  pool?: KnownPool
  host?: string
  merchant?: string
  shopName?: string
  status?: string
  registryLine?: string
  registrySource?: string
  sources?: string[]
  notes?: string[]
  saved?: Identity & { text: string }
  shortText: string
  text: string
}
type Source = { kind: string, id: string, url: string, text: string }
type Citation = { sourceId: string, quote: string }
interface Report {
  supplier?: { legalName: string, shopName: string, invoiceNumber: string, citations: Citation[] } | null
  findings?: { field: string, basis: string, value: unknown, citations: Citation[] }[]
}
export const websiteKinds: readonly WebsiteKind[]
export function websiteHost(address: unknown): string
export function readTaxPage(text: string): TaxReading
export function taxPageAddress(number: string): string
export function taxLine(page?: TaxPage | null, purchaseDate?: string): string
export function block<T extends Partial<OrderPartyBlock>>(fields: T): T & OrderPartyBlock
export function capturedTaxPage(number: string, sources: (Source & { capturedAt: string })[]): TaxPage | null
export function auctionId(address: string): string
export function auctionSellerIdentity(sellerId: string): string
export function readAuctionPage(id: string, html: string):
  { state: 'unreadable', reason: 'no_flag' } | { state: 'store', sellerId: string } | { state: 'private' }
export function orderAddresses(order: Order): string[]
export function sellerTarget(order: Order, address: string, website?: DisplayRow | null):
  { kind: 'item' | 'seller-id', identity: string } |
  { kind: 'no-address' | 'unknown' | 'auction' | 'file-private' | 'private' | 'own' | 'site-private' | 'waiting-site' }
export function retryableWorkerFailure(code: string): boolean
export type SellerBusinessKind = 'business' | 'private' | 'unsettled'
export function sellerBusinessKind(order: Order, address: string, website?: DisplayRow | null,
  auctionPage?: { state?: string } | null): SellerBusinessKind
export const workerFailures: readonly string[]
export const lookupRetryLimit: number
export function failureText(code: string): string
export function sameSite(lookupHost: string, pageHost: string): boolean
export function sortLookupResult(input: { type: 'website' | 'seller', host: string, report: Report, sources: Source[], day: string,
  website?: Identity | null }): { kind: WebsiteKind | SellerKind | '', shown: LookupDisplay }
export function withKnown<T extends DisplayRow>(row: T | null | undefined, entry?: KnownEntry | null): T | DisplayRow | null | undefined
export function websiteBlock(address: string, row?: DisplayRow | null, purchaseDate?: string): OrderPartyBlock
export function sellerBlock(order: Order, address: string, website?: DisplayRow | null, seller?: DisplayRow | null,
  auctionPage?: { state?: string, reason?: string, day?: string, retryable?: boolean } | null): OrderPartyBlock

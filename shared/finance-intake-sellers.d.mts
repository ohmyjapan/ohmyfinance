import type { IntakeExtra, IntakeValues } from './finance-intake.mjs'

export type WebsiteKind = '自社販売' | '出店者が販売' | '個人が出品' | '出店者と個人'
type SellerKind = '事業者' | '個人' | '特定できない'
type Order = { values?: Partial<IntakeValues>, extra?: IntakeExtra }
type Identity = { company?: string, number?: string }
export interface LookupDisplay extends Identity {
  state: 'found' | 'no-company' | 'private' | 'unidentified' | 'failed'
  day?: string
  failure?: string
  shopName?: string
  sources?: string[]
  notes?: string[]
}
export interface DisplayRow {
  state?: string
  failure?: string
  retryStopped?: boolean
  shown?: LookupDisplay
  kind?: string
  correction?: Identity & { day?: string, private?: boolean, kind?: string }
}
export interface OrderPartyBlock extends Identity {
  host?: string
  merchant?: string
  shopName?: string
  status?: string
  registryLine?: string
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
export function auctionId(address: string): string
export function auctionSellerIdentity(sellerId: string): string
export function readAuctionPage(id: string, html: string):
  { state: 'unreadable', reason: 'no_flag' } | { state: 'store', sellerId: string } | { state: 'private' }
export function orderAddresses(order: Order): string[]
export function sellerTarget(order: Order, address: string, website?: DisplayRow | null):
  { kind: 'item' | 'seller-id', identity: string } |
  { kind: 'no-address' | 'unknown' | 'auction' | 'file-private' | 'private' | 'own' | 'site-private' | 'waiting-site' }
export function retryableWorkerFailure(code: string): boolean
export const workerFailures: readonly string[]
export function failureText(code: string): string
export function sortLookupResult(input: { type: 'website' | 'seller', host: string, report: Report, sources: Source[], day: string,
  website?: Identity | null }): { kind: WebsiteKind | SellerKind | '', shown: LookupDisplay }
export function websiteBlock(address: string, row?: DisplayRow | null): OrderPartyBlock
export function sellerBlock(order: Order, address: string, website?: DisplayRow | null, seller?: DisplayRow | null,
  auctionPage?: { state?: string, reason?: string, day?: string, retryable?: boolean } | null): OrderPartyBlock

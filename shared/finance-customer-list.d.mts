import type { WorkSheet } from 'xlsx'
import type { DisplayRow, OrderPartyBlock, SellerBusinessKind } from './finance-intake-sellers.mjs'

export class CustomerListError extends Error {
  statusCode: number
  constructor(message: string, statusCode?: number)
}

export type ListColumn = 'カード' | '楽天銀行' | 'PAYPAY銀行' | '代引き'
export interface CustomerListRow {
  sourceRow: number
  column: ListColumn
  name: string
  foldedName: string
  company: string
  numberCell: string
  number: string
  invalidNumber: boolean
  status: string
}
export interface CustomerListCounts {
  read: number
  kept: number
  noName: number
  noCompany: number
}
export function readCustomerListSheet(sheet: WorkSheet): { rows: CustomerListRow[], counts: CustomerListCounts }
export function usableListNumber(row: Pick<CustomerListRow, 'number' | 'invalidNumber'>): string
export type ListMatchRow = Omit<CustomerListRow, 'numberCell'>
type NameIndex = Map<ListColumn, Map<string, ListMatchRow[]>>
export type ListMatch = { state: 'absent' } | { state: 'conflict', count: number } | { state: 'matched', row: ListMatchRow }
export type ListSource = 'store' | 'delivery' | 'confirmed' | 'fit' | 'payment'
export type ListStatement = { name: string, columns: ListColumn[] }
export interface CustomerListLine {
  source: ListSource
  name: string
  day: string
  company?: string
  number?: string
  status?: string
  sourceRow?: number
  text: string
  shortText?: string
}
export function indexCustomerListRows(rows: ListMatchRow[]): NameIndex
export function exactListMatch(index: NameIndex, columns: ListColumn[], name: string): ListMatch
export function orderStoreName(order: { values?: { merchant?: string } }, kinds: SellerBusinessKind[]): string
export type FitOrder = { _id?: unknown, id?: string, archived?: boolean, values?: { purchaseDate?: string, amount?: string | number, orderId?: string },
  extra?: { 決済方法?: string, ファイルの種類?: string, まとめ払い先?: string } }
export type ListCardImport = { accountId: unknown, rows: unknown[], sourceStatus?: string, period?: { start: string, end: string } }
export type CardExpense = { paymentKey: string, cardAccountId: string, kind: 'card', name: string, date: string, amount: number }
export type OrderFit = ({ state: 'one' } & CardExpense | { state: 'several' | 'waiting' | 'none', cardAccountId: string }) & { paidUnder?: boolean, payingOrderId?: string }
export function chooseOrderFits(orders: FitOrder[], pairs: Map<string, string>, batches: ListCardImport[], confirmedOrderIds: Set<string>,
  claimedPaymentKeys: Set<string>): Map<string, OrderFit>
export function cardExpenseLines(batches: ListCardImport[]): CardExpense[]
export function pairingCounts(orders: FitOrder[], cardIds: string[], batches: ListCardImport[], pairs: Map<string, string>):
  { label: string, cardAccountId: string, sameDayOrders: number, paired: boolean }[]
export function customerListLine(match: ListMatch, source: ListSource, name: string, day: string): CustomerListLine
export function statementNames(name: string): string[]
export function orderCustomerList(index: NameIndex, storeName: string, host: string, day: string, payments?: ListStatement[], fit?: OrderFit, paired?: boolean):
  { day: string, lines: CustomerListLine[], text: string, shortText: string }
export type StandingContext = { business: SellerBusinessKind, own: boolean, site?: DisplayRow, seller?: DisplayRow, mainSite?: DisplayRow }
export function listPageNumber(line: CustomerListLine): string
export function applyListStanding<T extends { website: OrderPartyBlock, sellers: OrderPartyBlock[] }>(parties: T,
  list: ReturnType<typeof orderCustomerList>, context: StandingContext, purchaseDate?: string,
  pages?: Map<string, DisplayRow['taxPage']>): T & { customerList: ReturnType<typeof orderCustomerList> }

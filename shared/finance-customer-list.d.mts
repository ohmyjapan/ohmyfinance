import type { WorkSheet } from 'xlsx'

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

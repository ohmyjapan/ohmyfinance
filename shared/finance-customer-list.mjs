import { utils } from 'xlsx'
import { normalizeMerchant } from './finance-draft.mjs'
import { tNumberPattern } from './finance-company-public-research.mjs'

const nameColumns = ['カード', '楽天銀行', 'PAYPAY銀行', '代引き']
const headers = ['会社名', 'T番号', 'T番号7', ...nameColumns]

// Only these errors may be returned to an uploader or printed by the command.
export class CustomerListError extends Error {
  constructor(message, statusCode = 400) {
    super(message)
    this.statusCode = statusCode
  }
}

function invalidCheckDigit(number) {
  // Japanese corporate numbers put the check digit before the twelve base digits.
  let sum = 0
  for (let i = 2; i < number.length; i++) sum += Number(number[i]) * (i % 2 === 0 ? 2 : 1)
  return Number(number[1]) !== 9 - sum % 9
}

export function usableListNumber(row) {
  return row.invalidNumber ? '' : row.number
}

function deliveryHost(name) {
  try {
    const url = new URL(name.includes('://') ? name : 'https://' + name)
    return url.hostname
  } catch { return '' }
}

export function readCustomerListSheet(sheet) {
  const range = utils.decode_range(sheet?.['!fullref'] || sheet?.['!ref'] || 'A1')
  const columns = new Map()
  for (let c = range.s.c; c <= range.e.c; c++) {
    const letter = utils.encode_col(c)
    const header = String(sheet?.[letter + '1']?.v ?? '').trim()
    if (headers.includes(header) && !columns.has(header)) columns.set(header, letter)
  }
  const missing = headers.filter(header => !columns.has(header))
  if (missing.length) throw new CustomerListError('Missing list headers: ' + missing.join(', '))
  if (range.e.r > 50000) throw new CustomerListError('Customer list exceeds 50000 data rows', 413)

  const rows = []
  const counts = { read: 0, kept: 0, noName: 0, noCompany: 0 }
  for (let sourceRow = 2; sourceRow <= range.e.r + 1; sourceRow++) {
    const cell = header => String(sheet[columns.get(header) + sourceRow]?.v ?? '')
    const company = cell('会社名'), numberCell = cell('T番号'), status = cell('T番号7')
    const names = nameColumns.map(column => ({ column, name: cell(column) })).filter(entry => entry.name.trim())
    if (!company.trim() && !numberCell.trim() && !status.trim() && !names.length) continue
    counts.read++
    if (!names.length) { counts.noName++; continue }
    if (!company.trim()) { counts.noCompany++; continue }
    const number = tNumberPattern.test(numberCell) ? numberCell : ''
    const invalidNumber = !!number && invalidCheckDigit(number)
    for (const { column, name } of names) {
      const foldedName = column === '代引き' ? deliveryHost(name.trim()) : normalizeMerchant(name)
      rows.push({ sourceRow, column, name, foldedName, company, numberCell, number, invalidNumber, status })
    }
  }
  counts.kept = rows.length
  return { rows, counts }
}

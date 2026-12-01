/**
 * The books of a branch (finance-platform SM-12, FD-6): a journal derived from
 * the documents at read time, plus the manual entries D1 stores (0038). Each
 * derived entry balances by construction; nothing here reads or writes data.
 * Imports nothing, so the node tests can load it directly.
 */

export type LedgerKind = 'asset' | 'liability' | 'equity' | 'income' | 'expense'

/** The chart of accounts; D1 0038 seeds the same rows (`invoice_ledger_account`). */
export const LEDGER_ACCOUNTS = [
  { code: '1000', name: 'Cash in drawer', kind: 'asset', manual: true },
  { code: '1010', name: 'Bank and payment providers', kind: 'asset', manual: true },
  { code: '1200', name: 'Input GST', kind: 'asset', manual: true },
  { code: '1900', name: 'Other assets', kind: 'asset', manual: true },
  { code: '2100', name: 'Output CGST', kind: 'liability', manual: false },
  { code: '2110', name: 'Output SGST', kind: 'liability', manual: false },
  { code: '2200', name: 'Supplier payables', kind: 'liability', manual: true },
  { code: '2300', name: 'Refunds payable', kind: 'liability', manual: true },
  { code: '2900', name: 'Other liabilities', kind: 'liability', manual: true },
  { code: '3000', name: "Owner's capital", kind: 'equity', manual: true },
  { code: '4000', name: 'Service revenue', kind: 'income', manual: false },
  { code: '4100', name: 'Membership revenue', kind: 'income', manual: false },
  { code: '4900', name: 'Sales returns', kind: 'income', manual: false },
  { code: '4950', name: 'Cash over and short', kind: 'income', manual: true },
  { code: '4990', name: 'Other income', kind: 'income', manual: true },
  { code: '5000', name: 'Consumables', kind: 'expense', manual: true },
  { code: '5100', name: 'Rent', kind: 'expense', manual: true },
  { code: '5200', name: 'Utilities', kind: 'expense', manual: true },
  { code: '5300', name: 'Salaries and wages', kind: 'expense', manual: true },
  { code: '5400', name: 'Marketing', kind: 'expense', manual: true },
  { code: '5900', name: 'Other expenses', kind: 'expense', manual: true },
  { code: '5990', name: 'Rounding differences', kind: 'expense', manual: true },
] as const satisfies readonly { code: string; name: string; kind: LedgerKind; manual: boolean }[]

export type AccountCode = (typeof LEDGER_ACCOUNTS)[number]['code']

const accountByCode = new Map<string, (typeof LEDGER_ACCOUNTS)[number]>(
  LEDGER_ACCOUNTS.map((account) => [account.code, account]),
)

export function ledgerAccount(code: string) {
  return accountByCode.get(code)
}

/** Accounts a manual entry may post to. */
export const MANUAL_ACCOUNTS = LEDGER_ACCOUNTS.filter((account) => account.manual)

const ACCOUNT = {
  cash: '1000',
  bank: '1010',
  inputGst: '1200',
  outputCgst: '2100',
  outputSgst: '2110',
  supplierPayables: '2200',
  refundsPayable: '2300',
  serviceRevenue: '4000',
  membershipRevenue: '4100',
  salesReturns: '4900',
  cashOverShort: '4950',
  rounding: '5990',
} as const satisfies Record<string, AccountCode>

/** Supplier bill categories and the expense account each posts to. */
export const EXPENSE_ACCOUNT = {
  consumables: '5000',
  rent: '5100',
  utilities: '5200',
  other: '5900',
} as const satisfies Record<string, AccountCode>

export type JournalLine = { account: AccountCode; debit: number; credit: number }

export type EntryKind =
  | 'invoice'
  | 'credit_note'
  | 'refund_payout'
  | 'supplier_bill'
  | 'supplier_payment'
  | 'deposit'
  | 'cash_count'
  | 'manual'

export type JournalEntry = {
  date: string
  kind: EntryKind
  reference: string
  memo: string
  lines: JournalLine[]
  /** Set on manual entries. */
  manual?: BookManualEntry
}

export type ReceiptMethod = 'cash' | 'upi' | 'card' | 'online' | 'bank_transfer'

export type BookInvoice = {
  number: string
  issuedOn: string
  type: 'service' | 'membership_purchase' | 'membership_session' | null
  taxablePaise: number
  cgstPaise: number
  sgstPaise: number
  /** How it was paid: one tender, or the split the invoice records. */
  tenders: { method: ReceiptMethod; amountPaise: number }[]
}

export type BookCreditNote = {
  number: string
  issuedOn: string
  invoiceNumber: string
  amountPaise: number
  taxablePaise: number
  cgstPaise: number
  sgstPaise: number
}

export type BookRefundPayout = {
  invoiceNumber: string
  paidOn: string
  method: ReceiptMethod
  amountPaise: number
}

export type BookSupplierBill = {
  supplier: string
  billNumber: string
  billedOn: string
  category: keyof typeof EXPENSE_ACCOUNT
  totalPaise: number
  gstPaise: number | null
}

export type BookSupplierPayment = {
  supplier: string
  billNumber: string
  paidOn: string
  method: ReceiptMethod
  amountPaise: number
}

export type BookDeposit = { reference: string; creditedOn: string; amountPaise: number }

/** The variance of a day's latest cash count, when that count is approved. */
export type BookCashCount = { day: string; revision: number; variancePaise: number }

export type BookManualEntry = {
  id: string
  date: string
  memo: string
  lines: JournalLine[]
  reversesId: string | null
  reversedBy: string | null
  createdBy: string
  createdAt: number
}

export type BookDocuments = {
  invoices: BookInvoice[]
  creditNotes: BookCreditNote[]
  refundPayouts: BookRefundPayout[]
  supplierBills: BookSupplierBill[]
  supplierPayments: BookSupplierPayment[]
  deposits: BookDeposit[]
  cashCounts: BookCashCount[]
  manual: BookManualEntry[]
}

const debit = (account: AccountCode, amount: number): JournalLine => ({
  account,
  debit: amount,
  credit: 0,
})
const credit = (account: AccountCode, amount: number): JournalLine => ({
  account,
  debit: 0,
  credit: amount,
})
const receiptAccount = (method: ReceiptMethod): AccountCode =>
  method === 'cash' ? ACCOUNT.cash : ACCOUNT.bank

/** The lines with an amount, plus a rounding line when they don't balance. */
function settle(lines: JournalLine[]): JournalLine[] {
  const kept = lines.filter((line) => line.debit > 0 || line.credit > 0)
  const difference = kept.reduce((sum, line) => sum + line.debit - line.credit, 0)
  if (difference > 0) kept.push(credit(ACCOUNT.rounding, difference))
  if (difference < 0) kept.push(debit(ACCOUNT.rounding, -difference))
  return kept
}

const KIND_ORDER: Record<EntryKind, number> = {
  invoice: 0,
  credit_note: 1,
  refund_payout: 2,
  cash_count: 3,
  deposit: 4,
  supplier_bill: 5,
  supplier_payment: 6,
  manual: 7,
}

/** The month's journal: one entry per document, then the manual entries, by date. */
export function deriveJournal(documents: BookDocuments): JournalEntry[] {
  const entries: JournalEntry[] = []
  for (const invoice of documents.invoices) {
    const revenue =
      invoice.type === 'membership_purchase' ? ACCOUNT.membershipRevenue : ACCOUNT.serviceRevenue
    const lines = settle([
      ...invoice.tenders.map((tender) => debit(receiptAccount(tender.method), tender.amountPaise)),
      credit(revenue, invoice.taxablePaise),
      credit(ACCOUNT.outputCgst, invoice.cgstPaise),
      credit(ACCOUNT.outputSgst, invoice.sgstPaise),
    ])
    if (lines.length) {
      entries.push({
        date: invoice.issuedOn,
        kind: 'invoice',
        reference: invoice.number,
        memo: invoice.type === 'membership_purchase' ? 'Membership sold' : 'Services invoiced',
        lines,
      })
    }
  }
  for (const note of documents.creditNotes) {
    entries.push({
      date: note.issuedOn,
      kind: 'credit_note',
      reference: note.number,
      memo: `Credit note on ${note.invoiceNumber}`,
      lines: settle([
        debit(ACCOUNT.salesReturns, note.taxablePaise),
        debit(ACCOUNT.outputCgst, note.cgstPaise),
        debit(ACCOUNT.outputSgst, note.sgstPaise),
        credit(ACCOUNT.refundsPayable, note.amountPaise),
      ]),
    })
  }
  for (const payout of documents.refundPayouts) {
    entries.push({
      date: payout.paidOn,
      kind: 'refund_payout',
      reference: payout.invoiceNumber,
      memo: `Refund paid back by ${payout.method.replace('_', ' ')}`,
      lines: [
        debit(ACCOUNT.refundsPayable, payout.amountPaise),
        credit(receiptAccount(payout.method), payout.amountPaise),
      ],
    })
  }
  for (const count of documents.cashCounts) {
    if (count.variancePaise === 0) continue
    const over = count.variancePaise > 0
    const amount = Math.abs(count.variancePaise)
    entries.push({
      date: count.day,
      kind: 'cash_count',
      reference: `Cash count ${count.day} rev ${count.revision}`,
      memo: over ? 'Cash over at the approved count' : 'Cash short at the approved count',
      lines: over
        ? [debit(ACCOUNT.cash, amount), credit(ACCOUNT.cashOverShort, amount)]
        : [debit(ACCOUNT.cashOverShort, amount), credit(ACCOUNT.cash, amount)],
    })
  }
  for (const deposit of documents.deposits) {
    entries.push({
      date: deposit.creditedOn,
      kind: 'deposit',
      reference: deposit.reference,
      memo: 'Cash deposited to the bank',
      lines: [debit(ACCOUNT.bank, deposit.amountPaise), credit(ACCOUNT.cash, deposit.amountPaise)],
    })
  }
  for (const bill of documents.supplierBills) {
    const gst = bill.gstPaise ?? 0
    entries.push({
      date: bill.billedOn,
      kind: 'supplier_bill',
      reference: `${bill.supplier} · ${bill.billNumber}`,
      memo: 'Supplier bill',
      lines: settle([
        debit(EXPENSE_ACCOUNT[bill.category], bill.totalPaise - gst),
        debit(ACCOUNT.inputGst, gst),
        credit(ACCOUNT.supplierPayables, bill.totalPaise),
      ]),
    })
  }
  for (const payment of documents.supplierPayments) {
    entries.push({
      date: payment.paidOn,
      kind: 'supplier_payment',
      reference: `${payment.supplier} · ${payment.billNumber}`,
      memo: `Supplier paid by ${payment.method.replace('_', ' ')}`,
      lines: [
        debit(ACCOUNT.supplierPayables, payment.amountPaise),
        credit(receiptAccount(payment.method), payment.amountPaise),
      ],
    })
  }
  for (const entry of documents.manual) {
    entries.push({
      date: entry.date,
      kind: 'manual',
      reference: entry.reversesId ? 'Reversal' : 'Manual entry',
      memo: entry.memo,
      lines: entry.lines,
      manual: entry,
    })
  }
  return entries.sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
      a.reference.localeCompare(b.reference),
  )
}

export type TrialBalanceRow = {
  code: AccountCode
  name: string
  kind: LedgerKind
  debitPaise: number
  creditPaise: number
}

/** Each account's debits and credits for the entries given, in chart order. */
export function trialBalance(entries: readonly JournalEntry[]) {
  const totals = new Map<string, { debit: number; credit: number }>()
  for (const entry of entries) {
    for (const line of entry.lines) {
      const total = totals.get(line.account) ?? { debit: 0, credit: 0 }
      total.debit += line.debit
      total.credit += line.credit
      totals.set(line.account, total)
    }
  }
  const rows: TrialBalanceRow[] = []
  for (const account of LEDGER_ACCOUNTS) {
    const total = totals.get(account.code)
    if (!total) continue
    rows.push({
      code: account.code,
      name: account.name,
      kind: account.kind,
      debitPaise: total.debit,
      creditPaise: total.credit,
    })
  }
  return {
    rows,
    debitPaise: rows.reduce((sum, row) => sum + row.debitPaise, 0),
    creditPaise: rows.reduce((sum, row) => sum + row.creditPaise, 0),
  }
}

/** Income and expenses of the entries given; income net of sales returns. */
export function profitAndLoss(entries: readonly JournalEntry[]) {
  const { rows } = trialBalance(entries)
  const income = rows
    .filter((row) => row.kind === 'income')
    .map((row) => ({
      code: row.code,
      name: row.name,
      amountPaise: row.creditPaise - row.debitPaise,
    }))
  const expenses = rows
    .filter((row) => row.kind === 'expense')
    .map((row) => ({
      code: row.code,
      name: row.name,
      amountPaise: row.debitPaise - row.creditPaise,
    }))
  const incomePaise = income.reduce((sum, row) => sum + row.amountPaise, 0)
  const expensesPaise = expenses.reduce((sum, row) => sum + row.amountPaise, 0)
  return { income, expenses, incomePaise, expensesPaise, profitPaise: incomePaise - expensesPaise }
}

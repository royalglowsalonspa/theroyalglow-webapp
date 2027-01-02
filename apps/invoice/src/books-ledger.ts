/**
 * The books of a branch (finance-platform SM-12, FD-6): a journal derived from
 * the documents at read time, plus the manual entries D1 stores (0038). Each
 * derived entry balances by construction; nothing here reads or writes data.
 * Imports nothing, so the node tests can load it directly.
 */

export type LedgerKind = 'asset' | 'liability' | 'equity' | 'income' | 'expense'

/**
 * The chart of accounts; D1 0038 seeds the same rows (`invoice_ledger_account`).
 * `manual`: manual entries may debit and credit it. `manualDebit` (D1 0039):
 * they may only debit it, to record GST paid to the government; only a
 * reversal credits it back.
 */
export const LEDGER_ACCOUNTS = [
  { code: '1000', name: 'Cash in drawer', kind: 'asset', manual: true },
  { code: '1010', name: 'Bank and payment providers', kind: 'asset', manual: true },
  { code: '1200', name: 'Input GST', kind: 'asset', manual: true },
  { code: '1900', name: 'Other assets', kind: 'asset', manual: true },
  { code: '2100', name: 'Output CGST', kind: 'liability', manual: false, manualDebit: true },
  { code: '2110', name: 'Output SGST', kind: 'liability', manual: false, manualDebit: true },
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
] as const satisfies readonly {
  code: string
  name: string
  kind: LedgerKind
  manual: boolean
  manualDebit?: true
}[]

export type AccountCode = (typeof LEDGER_ACCOUNTS)[number]['code']

const accountByCode = new Map<string, (typeof LEDGER_ACCOUNTS)[number]>(
  LEDGER_ACCOUNTS.map((account) => [account.code, account]),
)

export function ledgerAccount(code: string) {
  return accountByCode.get(code)
}

/** Whether manual entries may only debit the account (GST paid; D1 0039). */
export function debitOnly(code: string) {
  const account = accountByCode.get(code)
  return Boolean(account && !account.manual && 'manualDebit' in account && account.manualDebit)
}

/** Accounts a manual entry may post to; output GST only as a debit. */
export const MANUAL_ACCOUNTS = LEDGER_ACCOUNTS.filter(
  (account) => account.manual || debitOnly(account.code),
)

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

/** Debits and credits per account code. */
export type AccountTotals = Map<string, { debit: number; credit: number }>

function addTo(totals: AccountTotals, account: string, debit: number, credit: number) {
  if (!debit && !credit) return
  const total = totals.get(account) ?? { debit: 0, credit: 0 }
  total.debit += debit
  total.credit += credit
  totals.set(account, total)
}

/** Each account's debits and credits over the entries given. */
export function totalsOf(entries: readonly JournalEntry[]): AccountTotals {
  const totals: AccountTotals = new Map()
  for (const entry of entries) {
    for (const line of entry.lines) addTo(totals, line.account, line.debit, line.credit)
  }
  return totals
}

/** The totals added together, account by account. */
export function mergeTotals(...parts: readonly AccountTotals[]): AccountTotals {
  const merged: AccountTotals = new Map()
  for (const part of parts) {
    for (const [account, total] of part) addTo(merged, account, total.debit, total.credit)
  }
  return merged
}

/** Each account's debits and credits for the entries given, in chart order. */
export function trialBalance(entries: readonly JournalEntry[]) {
  const totals = totalsOf(entries)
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

/**
 * The sums the posting rules need, over any set of documents. D1 computes
 * the same sums for everything before a month (books-store), so balances
 * brought forward never re-derive years of documents; aggregateDocuments is
 * the reference the tests hold D1 to.
 */
export type BookAggregates = {
  serviceTaxablePaise: number
  membershipTaxablePaise: number
  invoiceCgstPaise: number
  invoiceSgstPaise: number
  receiptsPaise: number
  cashReceiptsPaise: number
  invoiceRoundingCreditPaise: number
  invoiceRoundingDebitPaise: number
  creditTaxablePaise: number
  creditCgstPaise: number
  creditSgstPaise: number
  creditAmountPaise: number
  creditRoundingCreditPaise: number
  creditRoundingDebitPaise: number
  payoutPaise: number
  cashPayoutPaise: number
  cashOverPaise: number
  cashShortPaise: number
  depositPaise: number
  bills: Record<keyof typeof EXPENSE_ACCOUNT, { totalPaise: number; gstPaise: number }>
  supplierPaidPaise: number
  cashSupplierPaidPaise: number
  manual: AccountTotals
}

export function emptyAggregates(): BookAggregates {
  const bill = () => ({ totalPaise: 0, gstPaise: 0 })
  return {
    serviceTaxablePaise: 0,
    membershipTaxablePaise: 0,
    invoiceCgstPaise: 0,
    invoiceSgstPaise: 0,
    receiptsPaise: 0,
    cashReceiptsPaise: 0,
    invoiceRoundingCreditPaise: 0,
    invoiceRoundingDebitPaise: 0,
    creditTaxablePaise: 0,
    creditCgstPaise: 0,
    creditSgstPaise: 0,
    creditAmountPaise: 0,
    creditRoundingCreditPaise: 0,
    creditRoundingDebitPaise: 0,
    payoutPaise: 0,
    cashPayoutPaise: 0,
    cashOverPaise: 0,
    cashShortPaise: 0,
    depositPaise: 0,
    bills: { consumables: bill(), rent: bill(), utilities: bill(), other: bill() },
    supplierPaidPaise: 0,
    cashSupplierPaidPaise: 0,
    manual: new Map(),
  }
}

/** The sums of documents already chosen for the books (the reference for D1's sums). */
export function aggregateDocuments(documents: BookDocuments): BookAggregates {
  const sums = emptyAggregates()
  for (const invoice of documents.invoices) {
    const receipts = invoice.tenders.reduce((sum, tender) => sum + tender.amountPaise, 0)
    const cash = invoice.tenders
      .filter((tender) => tender.method === 'cash')
      .reduce((sum, tender) => sum + tender.amountPaise, 0)
    const difference = receipts - invoice.taxablePaise - invoice.cgstPaise - invoice.sgstPaise
    if (invoice.type === 'membership_purchase') sums.membershipTaxablePaise += invoice.taxablePaise
    else sums.serviceTaxablePaise += invoice.taxablePaise
    sums.invoiceCgstPaise += invoice.cgstPaise
    sums.invoiceSgstPaise += invoice.sgstPaise
    sums.receiptsPaise += receipts
    sums.cashReceiptsPaise += cash
    sums.invoiceRoundingCreditPaise += Math.max(difference, 0)
    sums.invoiceRoundingDebitPaise += Math.max(-difference, 0)
  }
  for (const note of documents.creditNotes) {
    const difference = note.taxablePaise + note.cgstPaise + note.sgstPaise - note.amountPaise
    sums.creditTaxablePaise += note.taxablePaise
    sums.creditCgstPaise += note.cgstPaise
    sums.creditSgstPaise += note.sgstPaise
    sums.creditAmountPaise += note.amountPaise
    sums.creditRoundingCreditPaise += Math.max(difference, 0)
    sums.creditRoundingDebitPaise += Math.max(-difference, 0)
  }
  for (const payout of documents.refundPayouts) {
    sums.payoutPaise += payout.amountPaise
    if (payout.method === 'cash') sums.cashPayoutPaise += payout.amountPaise
  }
  for (const count of documents.cashCounts) {
    sums.cashOverPaise += Math.max(count.variancePaise, 0)
    sums.cashShortPaise += Math.max(-count.variancePaise, 0)
  }
  for (const deposit of documents.deposits) sums.depositPaise += deposit.amountPaise
  for (const bill of documents.supplierBills) {
    sums.bills[bill.category].totalPaise += bill.totalPaise
    sums.bills[bill.category].gstPaise += bill.gstPaise ?? 0
  }
  for (const payment of documents.supplierPayments) {
    sums.supplierPaidPaise += payment.amountPaise
    if (payment.method === 'cash') sums.cashSupplierPaidPaise += payment.amountPaise
  }
  for (const entry of documents.manual) {
    for (const line of entry.lines) addTo(sums.manual, line.account, line.debit, line.credit)
  }
  return sums
}

/**
 * The account totals the posting rules give for the sums: the same totals
 * deriveJournal and totalsOf give for the documents behind them.
 */
export function aggregateTotals(sums: BookAggregates): AccountTotals {
  const totals: AccountTotals = new Map()
  const post = (account: AccountCode, debit: number, credit: number) =>
    addTo(totals, account, debit, credit)
  post(ACCOUNT.cash, sums.cashReceiptsPaise, 0)
  post(ACCOUNT.bank, sums.receiptsPaise - sums.cashReceiptsPaise, 0)
  post(ACCOUNT.serviceRevenue, 0, sums.serviceTaxablePaise)
  post(ACCOUNT.membershipRevenue, 0, sums.membershipTaxablePaise)
  post(ACCOUNT.outputCgst, sums.creditCgstPaise, sums.invoiceCgstPaise)
  post(ACCOUNT.outputSgst, sums.creditSgstPaise, sums.invoiceSgstPaise)
  post(
    ACCOUNT.rounding,
    sums.invoiceRoundingDebitPaise + sums.creditRoundingDebitPaise,
    sums.invoiceRoundingCreditPaise + sums.creditRoundingCreditPaise,
  )
  post(ACCOUNT.salesReturns, sums.creditTaxablePaise, 0)
  post(ACCOUNT.refundsPayable, sums.payoutPaise, sums.creditAmountPaise)
  post(ACCOUNT.cash, sums.cashOverPaise, sums.cashPayoutPaise + sums.cashShortPaise)
  post(ACCOUNT.bank, 0, sums.payoutPaise - sums.cashPayoutPaise)
  post(ACCOUNT.cashOverShort, sums.cashShortPaise, sums.cashOverPaise)
  post(ACCOUNT.bank, sums.depositPaise, 0)
  post(ACCOUNT.cash, 0, sums.depositPaise)
  for (const [category, bill] of Object.entries(sums.bills) as [
    keyof typeof EXPENSE_ACCOUNT,
    { totalPaise: number; gstPaise: number },
  ][]) {
    post(EXPENSE_ACCOUNT[category], bill.totalPaise - bill.gstPaise, 0)
    post(ACCOUNT.inputGst, bill.gstPaise, 0)
    post(ACCOUNT.supplierPayables, 0, bill.totalPaise)
  }
  post(ACCOUNT.supplierPayables, sums.supplierPaidPaise, 0)
  post(ACCOUNT.cash, 0, sums.cashSupplierPaidPaise)
  post(ACCOUNT.bank, 0, sums.supplierPaidPaise - sums.cashSupplierPaidPaise)
  for (const [account, total] of sums.manual) addTo(totals, account, total.debit, total.credit)
  return totals
}

const DEBIT_NATURE = new Set<LedgerKind>(['asset', 'expense'])

/** An account's balance in its own direction: debit for assets and expenses, credit otherwise. */
export function balanceOf(code: string, total: { debit: number; credit: number } | undefined) {
  if (!total) return 0
  const kind = ledgerAccount(code)?.kind
  return kind && DEBIT_NATURE.has(kind) ? total.debit - total.credit : total.credit - total.debit
}

/** Income less expenses over the totals given. */
export function profitOf(totals: AccountTotals) {
  let profit = 0
  for (const [code, total] of totals) {
    const kind = ledgerAccount(code)?.kind
    if (kind === 'income') profit += total.credit - total.debit
    if (kind === 'expense') profit -= total.debit - total.credit
  }
  return profit
}

export type TrialBalanceWithOpeningRow = TrialBalanceRow & {
  /** Positive: a debit balance; negative: a credit balance. */
  openingPaise: number
  closingPaise: number
}

/** The trial balance of the period's entries, with each account's balance before and after it. */
export function trialBalanceWithOpening(opening: AccountTotals, entries: readonly JournalEntry[]) {
  const period = totalsOf(entries)
  const rows: TrialBalanceWithOpeningRow[] = []
  for (const account of LEDGER_ACCOUNTS) {
    const before = opening.get(account.code) ?? { debit: 0, credit: 0 }
    const moved = period.get(account.code) ?? { debit: 0, credit: 0 }
    const openingPaise = before.debit - before.credit
    if (!openingPaise && !moved.debit && !moved.credit) continue
    rows.push({
      code: account.code,
      name: account.name,
      kind: account.kind,
      openingPaise,
      debitPaise: moved.debit,
      creditPaise: moved.credit,
      closingPaise: openingPaise + moved.debit - moved.credit,
    })
  }
  return {
    rows,
    debitPaise: rows.reduce((sum, row) => sum + row.debitPaise, 0),
    creditPaise: rows.reduce((sum, row) => sum + row.creditPaise, 0),
    openingPaise: rows.reduce((sum, row) => sum + row.openingPaise, 0),
    closingPaise: rows.reduce((sum, row) => sum + row.closingPaise, 0),
  }
}

/**
 * The balance sheet at the end of a period. `earlier` holds everything before
 * the financial year began; `year` the year so far, the period included. The
 * year's profit isn't closed to capital (no year-end entry exists), so it shows
 * on its own beside the profit brought forward from earlier years.
 */
export function balanceSheet(earlier: AccountTotals, year: AccountTotals) {
  const closing = mergeTotals(earlier, year)
  const section = (kind: LedgerKind) =>
    LEDGER_ACCOUNTS.filter((account) => account.kind === kind)
      .map((account) => ({
        code: account.code,
        name: account.name,
        amountPaise: balanceOf(account.code, closing.get(account.code)),
      }))
      .filter((row) => row.amountPaise !== 0)
  const assets = section('asset')
  const liabilities = section('liability')
  const capital = section('equity')
  const sum = (rows: { amountPaise: number }[]) =>
    rows.reduce((total, row) => total + row.amountPaise, 0)
  const profitBroughtForwardPaise = profitOf(earlier)
  const profitThisYearPaise = profitOf(year)
  const assetsPaise = sum(assets)
  const fundsPaise =
    sum(liabilities) + sum(capital) + profitBroughtForwardPaise + profitThisYearPaise
  return {
    assets,
    liabilities,
    capital,
    profitBroughtForwardPaise,
    profitThisYearPaise,
    assetsPaise,
    fundsPaise,
    balanced: assetsPaise === fundsPaise,
  }
}

/** The first day of the Indian financial year (1 April) that holds the month. */
export function financialYearStart(month: string) {
  const year = Number(month.slice(0, 4))
  return `${month.slice(5, 7) >= '04' ? year : year - 1}-04-01`
}

/** One CSV row per journal line: the journal the CA imports. */
export function journalRows(entries: readonly JournalEntry[]) {
  const rows: (string | number)[][] = []
  for (const [index, entry] of entries.entries()) {
    for (const line of entry.lines) {
      rows.push([
        index + 1,
        entry.date,
        entry.kind,
        entry.reference,
        entry.memo,
        line.account,
        ledgerAccount(line.account)?.name ?? line.account,
        line.debit,
        line.credit,
      ])
    }
  }
  return rows
}

export const JOURNAL_CSV_HEADER = [
  'entry',
  'date',
  'kind',
  'reference',
  'memo',
  'account_code',
  'account_name',
  'debit_paise',
  'credit_paise',
] as const

import type {
  BookCashCount,
  BookCreditNote,
  BookDeposit,
  BookDocuments,
  BookInvoice,
  BookManualEntry,
  BookRefundPayout,
  BookSupplierBill,
  BookSupplierPayment,
  JournalLine,
  ReceiptMethod,
} from './books-ledger'
import type { InvoiceEnv } from './env'
import { loadSnapshot } from './snapshot'

/**
 * The documents of a branch's IST month for its books (SM-12), read from D1,
 * and the manual entries D1 0038 stores. Test (provisional) invoices and
 * credit notes stay out of the books, like they stay out of GST; invoices
 * without saved tax facts can't be booked and are counted instead.
 */
const branchGrant = 'SELECT 1 FROM invoice_effective_grant WHERE email = ?1 AND branch_id = ?2'
const canRead = `EXISTS (${branchGrant} AND role IN ('owner', 'manager', 'accountant'))`

type InvoiceRow = {
  id: string
  branch_id: string
  invoice_number: string
  issued_at: string
  total_paise: number
  snapshot_hash: string
  snapshot_key: string
  issuedOn: string
  type: BookInvoice['type']
  method: ReceiptMethod
  split: number
  taxablePaise: number
  cgstPaise: number
  sgstPaise: number
  review: 'provisional' | 'reviewed' | null
  hasFacts: number
}

type EntryRow = {
  id: string
  date: string
  memo: string
  lines: string
  reversesId: string | null
  reversedBy: string | null
  createdBy: string
  createdAt: number
}

export type BookNotes = {
  /** Test invoices and credit notes left out of the books. */
  provisional: number
  /** Invoices of the month without saved tax facts, which can't be booked. */
  missingFacts: number
  /** Days whose latest cash count is waiting for approval. */
  unapprovedCashDays: number
}

export type MonthBooks = { documents: BookDocuments; notes: BookNotes; closed: boolean }

export async function readMonthBooks(
  env: InvoiceEnv,
  email: string,
  branch: string,
  month: string,
): Promise<MonthBooks | null> {
  const allowed = await env.DB.prepare(`SELECT 1 AS ok WHERE ${canRead}`)
    .bind(email, branch)
    .first()
  if (!allowed) return null
  const values = [branch, month, env.BILLING_SOURCE]
  const [invoices, creditNotes, payouts, bills, payments, deposits, counts, manual, state] =
    await env.DB.batch<Record<string, unknown>>([
      env.DB.prepare(`
        SELECT i.id, i.branch_id, i.invoice_number, i.issued_at, i.total_paise, i.snapshot_hash,
          i.snapshot_key, date(i.issued_at, '+330 minutes') AS issuedOn, f.invoice_type AS type,
          f.payment_method AS method, COALESCE(f.has_split_payment, 0) AS split,
          f.taxable_value_paise AS taxablePaise, f.cgst_paise AS cgstPaise, f.sgst_paise AS sgstPaise,
          f.tax_review_status AS review, f.invoice_id IS NOT NULL AS hasFacts
        FROM issued_invoice AS i LEFT JOIN invoice_register_fact AS f ON f.invoice_id = i.id
        WHERE i.branch_id = ?1 AND strftime('%Y-%m', i.issued_at, '+330 minutes') = ?2
        ORDER BY i.issued_at, i.invoice_number`).bind(...values.slice(0, 2)),
      env.DB.prepare(`
        SELECT c.credit_note_number AS number, date(c.issued_at, '+330 minutes') AS issuedOn,
          i.invoice_number AS invoiceNumber, c.amount_paise AS amountPaise,
          c.taxable_value_paise AS taxablePaise, c.cgst_paise AS cgstPaise, c.sgst_paise AS sgstPaise,
          c.tax_review_status AS review
        FROM issued_credit_note AS c JOIN issued_invoice AS i ON i.id = c.invoice_id
        WHERE c.branch_id = ?1 AND strftime('%Y-%m', c.issued_at, '+330 minutes') = ?2
        ORDER BY c.issued_at`).bind(...values.slice(0, 2)),
      env.DB.prepare(`
        SELECT i.invoice_number AS invoiceNumber, r.paid_out_on AS paidOn,
          r.paid_out_method AS method, r.amount_paise AS amountPaise
        FROM invoice_refund_request AS r JOIN issued_invoice AS i ON i.id = r.invoice_id
        WHERE i.branch_id = ?1 AND r.state = 'paid_out' AND substr(r.paid_out_on, 1, 7) = ?2
        ORDER BY r.paid_out_on, r.id`).bind(...values.slice(0, 2)),
      env.DB.prepare(`
        SELECT supplier, bill_number AS billNumber, billed_on AS billedOn, category,
          total_paise AS totalPaise, gst_paise AS gstPaise
        FROM invoice_supplier_bill
        WHERE branch_id = ?1 AND source = ?3 AND voided_at IS NULL AND substr(billed_on, 1, 7) = ?2
        ORDER BY billed_on, id`).bind(...values),
      env.DB.prepare(`
        SELECT b.supplier, b.bill_number AS billNumber, p.paid_on AS paidOn, p.method,
          p.amount_paise AS amountPaise
        FROM invoice_supplier_payment AS p JOIN invoice_supplier_bill AS b ON b.id = p.bill_id
        WHERE b.branch_id = ?1 AND b.source = ?3 AND p.voided_at IS NULL
          AND substr(p.paid_on, 1, 7) = ?2
        ORDER BY p.paid_on, p.id`).bind(...values),
      env.DB.prepare(`
        SELECT reference, credited_on AS creditedOn, amount_paise AS amountPaise
        FROM invoice_cash_deposit_evidence
        WHERE branch_id = ?1 AND source = ?3 AND voided_at IS NULL AND substr(credited_on, 1, 7) = ?2
        ORDER BY credited_on, id`).bind(...values),
      env.DB.prepare(`
        SELECT d.day, d.revision, d.variance_paise AS variancePaise,
          EXISTS (SELECT 1 FROM invoice_cash_close_approval AS a WHERE a.draft_id = d.id) AS approved
        FROM invoice_cash_close_draft AS d
        WHERE d.branch_id = ?1 AND d.source = ?3 AND substr(d.day, 1, 7) = ?2
          AND d.revision = (SELECT MAX(x.revision) FROM invoice_cash_close_draft AS x
            WHERE x.source = d.source AND x.branch_id = d.branch_id AND x.day = d.day)
        ORDER BY d.day`).bind(...values),
      env.DB.prepare(`
        SELECT e.id, e.entry_date AS date, e.memo, e.lines, e.reverses_id AS reversesId,
          r.id AS reversedBy, e.created_by AS createdBy, e.created_at AS createdAt
        FROM invoice_journal_entry AS e
        LEFT JOIN invoice_journal_entry AS r ON r.reverses_id = e.id
        WHERE e.branch_id = ?1 AND substr(e.entry_date, 1, 7) = ?2
        ORDER BY e.entry_date, e.created_at, e.id`).bind(...values.slice(0, 2)),
      env.DB.prepare(`
        SELECT state FROM invoice_month_close_state WHERE branch_id = ?1 AND month = ?2`).bind(
        ...values.slice(0, 2),
      ),
    ])
  const rows = <T>(result: { results: Record<string, unknown>[] } | undefined) =>
    (result?.results ?? []) as T[]

  const notes: BookNotes = { provisional: 0, missingFacts: 0, unapprovedCashDays: 0 }
  const booked: BookInvoice[] = []
  for (const invoice of rows<InvoiceRow>(invoices)) {
    if (!invoice.hasFacts) {
      notes.missingFacts += 1
      continue
    }
    if (invoice.review === 'provisional') {
      notes.provisional += 1
      continue
    }
    let tenders: BookInvoice['tenders'] = [
      { method: invoice.method, amountPaise: invoice.total_paise },
    ]
    if (invoice.split) {
      // The split lives in the invoice record, not in D1.
      const snapshot = await loadSnapshot(env.FILES, invoice)
      const split = snapshot.invoice.paymentTenders
      if (split?.length) {
        tenders = split.map((tender) => ({
          method: tender.method as ReceiptMethod,
          amountPaise: tender.amountPaise,
        }))
      }
    }
    booked.push({
      number: invoice.invoice_number,
      issuedOn: invoice.issuedOn,
      type: invoice.type,
      taxablePaise: invoice.taxablePaise,
      cgstPaise: invoice.cgstPaise,
      sgstPaise: invoice.sgstPaise,
      tenders,
    })
  }
  const notesOn: BookCreditNote[] = []
  for (const note of rows<BookCreditNote & { review: string }>(creditNotes)) {
    if (note.review === 'provisional') notes.provisional += 1
    else notesOn.push(note)
  }
  const cashCounts: BookCashCount[] = []
  for (const count of rows<BookCashCount & { approved: number }>(counts)) {
    if (count.approved) cashCounts.push(count)
    else notes.unapprovedCashDays += 1
  }
  const manualEntries: BookManualEntry[] = rows<EntryRow>(manual).map((entry) => ({
    ...entry,
    lines: JSON.parse(entry.lines) as JournalLine[],
  }))

  return {
    documents: {
      invoices: booked,
      creditNotes: notesOn,
      refundPayouts: rows<BookRefundPayout>(payouts),
      supplierBills: rows<BookSupplierBill>(bills),
      supplierPayments: rows<BookSupplierPayment>(payments),
      deposits: rows<BookDeposit>(deposits),
      cashCounts,
      manual: manualEntries,
    },
    notes,
    closed: rows<{ state: string }>(state)[0]?.state === 'closed',
  }
}

/** Post a manual entry, or replay one already posted with the same id (D1 0038 checks the rest). */
export async function postJournalEntry(
  env: InvoiceEnv,
  input: {
    id: string
    email: string
    branch: string
    date: string
    memo: string
    lines: JournalLine[]
    reversesId: string | null
  },
): Promise<'posted' | 'replay' | 'conflict'> {
  const { id, email, branch, date, memo, reversesId } = input
  const lines = JSON.stringify(input.lines)
  const [write, existing] = await env.DB.batch<{ same: number }>([
    env.DB.prepare(`
      INSERT INTO invoice_journal_entry (id, branch_id, entry_date, memo, lines, reverses_id,
        created_by, created_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) ON CONFLICT DO NOTHING`).bind(
      id,
      branch,
      date,
      memo,
      lines,
      reversesId,
      email,
      Date.now(),
    ),
    env.DB.prepare(`
      SELECT (branch_id = ?2 AND entry_date = ?3 AND memo = ?4 AND lines = ?5
        AND reverses_id IS ?6 AND created_by = ?7) AS same
      FROM invoice_journal_entry WHERE id = ?1`).bind(
      id,
      branch,
      date,
      memo,
      lines,
      reversesId,
      email,
    ),
  ])
  if (write?.meta.changes) return 'posted'
  return existing?.results[0]?.same ? 'replay' : 'conflict'
}

/** A manual entry of the branch, for its reversal. */
export async function readJournalEntry(env: InvoiceEnv, branch: string, id: string) {
  const row = await env.DB.prepare(`
    SELECT e.entry_date AS date, e.lines, e.reverses_id AS reversesId,
      (SELECT r.id FROM invoice_journal_entry AS r WHERE r.reverses_id = e.id) AS reversedBy
    FROM invoice_journal_entry AS e WHERE e.id = ?1 AND e.branch_id = ?2`)
    .bind(id, branch)
    .first<{ date: string; lines: string; reversesId: string | null; reversedBy: string | null }>()
  return row ? { ...row, lines: JSON.parse(row.lines) as JournalLine[] } : null
}

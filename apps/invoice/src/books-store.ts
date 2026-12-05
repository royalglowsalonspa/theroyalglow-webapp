import {
  type BookAggregates,
  type BookCashCount,
  type BookCreditNote,
  type BookDeposit,
  type BookDocuments,
  type BookInvoice,
  type BookManualEntry,
  type BookRefundPayout,
  type BookSupplierBill,
  type BookSupplierPayment,
  emptyAggregates,
  type JournalLine,
  type ReceiptMethod,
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
  /** JSON array of the saved split tenders, in order (0039). */
  tenders: string
}

type SnapshotRow = Pick<
  InvoiceRow,
  | 'id'
  | 'branch_id'
  | 'invoice_number'
  | 'issued_at'
  | 'total_paise'
  | 'snapshot_hash'
  | 'snapshot_key'
>

/**
 * Save a split invoice's tenders from its record (for invoices ingested before
 * 0039). The record is immutable, so this is a copy; D1 checks the pair.
 */
async function indexTenders(env: InvoiceEnv, invoice: SnapshotRow) {
  const snapshot = await loadSnapshot(env.FILES, invoice)
  const split = snapshot.invoice.paymentTenders
  if (!split?.length) return null
  const tenders = split.map((tender) => ({
    method: tender.method as ReceiptMethod,
    amountPaise: tender.amountPaise,
  }))
  await env.DB.prepare(`
    INSERT INTO invoice_payment_tender (invoice_id, position, method, amount_paise)
    SELECT ?1, t.key, t.value ->> '$.method', t.value ->> '$.amountPaise' FROM json_each(?2) AS t
    WHERE true -- an upsert's SELECT needs a WHERE clause, or ON CONFLICT parses as a join
    ON CONFLICT (invoice_id, position) DO NOTHING`)
    .bind(invoice.id, JSON.stringify(tenders))
    .run()
  return tenders
}

/** At most this many older split invoices are indexed per request. */
const INDEX_BATCH = 20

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
          f.tax_review_status AS review, f.invoice_id IS NOT NULL AS hasFacts,
          (SELECT json_group_array(json_object('method', t.method, 'amountPaise', t.amount_paise))
            FROM (SELECT method, amount_paise FROM invoice_payment_tender
              WHERE invoice_id = i.id ORDER BY position) AS t) AS tenders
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
      // The split is saved in D1 at ingest (0039); older invoices are indexed
      // from their record the first time the books read them.
      const saved = JSON.parse(invoice.tenders) as BookInvoice['tenders']
      const split = saved.length === 2 ? saved : await indexTenders(env, invoice)
      if (split?.length) tenders = split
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

export type BooksBalances = {
  /** Everything before the financial year began. */
  earlier: BookAggregates
  /** The financial year before the month. */
  year: BookAggregates
  notes: {
    /** Earlier invoices without saved tax facts, left out of the balances. */
    missingFacts: number
    /** Earlier test invoices and credit notes, left out like the month's. */
    provisional: number
    /** Earlier split invoices whose tenders aren't indexed yet. */
    unindexed: number
  }
}

type Bucketed = { bucket: 0 | 1 }
type InvoiceSums = Bucketed & {
  missingFacts: number
  provisional: number
  unindexed: number
  serviceTaxable: number
  membershipTaxable: number
  cgst: number
  sgst: number
  receipts: number
  cashReceipts: number
  roundingCredit: number
  roundingDebit: number
}

/**
 * The sums of a branch's documents before an IST month, split at the start of
 * its financial year, for balances brought forward (aggregateDocuments is the
 * reference these queries follow). The caller has checked the reader's access.
 */
export async function readBooksBalances(
  env: InvoiceEnv,
  branch: string,
  month: string,
  financialYearStart: string,
): Promise<BooksBalances> {
  const start = `${month}-01`
  const read = () =>
    env.DB.batch<Record<string, unknown>>([
      env.DB.prepare(`
        WITH booked AS (
          SELECT CASE WHEN date(i.issued_at, '+330 minutes') < ?3 THEN 0 ELSE 1 END AS bucket,
            i.total_paise AS total, f.invoice_id IS NULL AS missing,
            COALESCE(f.tax_review_status = 'provisional', 0) AS test,
            f.invoice_type IS 'membership_purchase' AS membership,
            f.payment_method = 'cash' AS cash, COALESCE(f.has_split_payment, 0) AS split,
            f.taxable_value_paise AS taxable, f.cgst_paise AS cgst, f.sgst_paise AS sgst,
            (SELECT COUNT(*) FROM invoice_payment_tender AS t WHERE t.invoice_id = i.id) AS tenders,
            (SELECT COALESCE(SUM(t.amount_paise), 0) FROM invoice_payment_tender AS t
              WHERE t.invoice_id = i.id AND t.method = 'cash') AS splitCash
          FROM issued_invoice AS i LEFT JOIN invoice_register_fact AS f ON f.invoice_id = i.id
          WHERE i.branch_id = ?1 AND date(i.issued_at, '+330 minutes') < ?2),
        kept AS (SELECT * FROM booked WHERE NOT missing AND NOT test)
        SELECT b.bucket, b.missingFacts, b.provisional,
          COALESCE(k.unindexed, 0) AS unindexed, COALESCE(k.serviceTaxable, 0) AS serviceTaxable,
          COALESCE(k.membershipTaxable, 0) AS membershipTaxable, COALESCE(k.cgst, 0) AS cgst,
          COALESCE(k.sgst, 0) AS sgst, COALESCE(k.receipts, 0) AS receipts,
          COALESCE(k.cashReceipts, 0) AS cashReceipts,
          COALESCE(k.roundingCredit, 0) AS roundingCredit,
          COALESCE(k.roundingDebit, 0) AS roundingDebit
        FROM (SELECT bucket, SUM(missing) AS missingFacts, SUM(NOT missing AND test) AS provisional
          FROM booked GROUP BY bucket) AS b
        LEFT JOIN (SELECT bucket, SUM(split AND tenders <> 2) AS unindexed,
            SUM(CASE WHEN membership THEN 0 ELSE taxable END) AS serviceTaxable,
            SUM(CASE WHEN membership THEN taxable ELSE 0 END) AS membershipTaxable,
            SUM(cgst) AS cgst, SUM(sgst) AS sgst, SUM(total) AS receipts,
            SUM(CASE WHEN split THEN splitCash WHEN cash THEN total ELSE 0 END) AS cashReceipts,
            SUM(MAX(total - taxable - cgst - sgst, 0)) AS roundingCredit,
            SUM(MAX(taxable + cgst + sgst - total, 0)) AS roundingDebit
          FROM kept GROUP BY bucket) AS k ON k.bucket = b.bucket`).bind(
        branch,
        start,
        financialYearStart,
      ),
      env.DB.prepare(`
        SELECT CASE WHEN date(issued_at, '+330 minutes') < ?3 THEN 0 ELSE 1 END AS bucket,
          SUM(tax_review_status = 'provisional') AS provisional,
          SUM(CASE WHEN tax_review_status = 'provisional' THEN 0 ELSE taxable_value_paise END) AS taxable,
          SUM(CASE WHEN tax_review_status = 'provisional' THEN 0 ELSE cgst_paise END) AS cgst,
          SUM(CASE WHEN tax_review_status = 'provisional' THEN 0 ELSE sgst_paise END) AS sgst,
          SUM(CASE WHEN tax_review_status = 'provisional' THEN 0 ELSE amount_paise END) AS amount,
          SUM(CASE WHEN tax_review_status = 'provisional' THEN 0
            ELSE MAX(taxable_value_paise + cgst_paise + sgst_paise - amount_paise, 0) END) AS roundingCredit,
          SUM(CASE WHEN tax_review_status = 'provisional' THEN 0
            ELSE MAX(amount_paise - taxable_value_paise - cgst_paise - sgst_paise, 0) END) AS roundingDebit
        FROM issued_credit_note
        WHERE branch_id = ?1 AND date(issued_at, '+330 minutes') < ?2 GROUP BY bucket`).bind(
        branch,
        start,
        financialYearStart,
      ),
      env.DB.prepare(`
        SELECT CASE WHEN r.paid_out_on < ?3 THEN 0 ELSE 1 END AS bucket,
          SUM(r.amount_paise) AS amount,
          SUM(CASE WHEN r.paid_out_method = 'cash' THEN r.amount_paise ELSE 0 END) AS cash
        FROM invoice_refund_request AS r JOIN issued_invoice AS i ON i.id = r.invoice_id
        WHERE i.branch_id = ?1 AND r.state = 'paid_out' AND r.paid_out_on < ?2
        GROUP BY bucket`).bind(branch, start, financialYearStart),
      env.DB.prepare(`
        SELECT CASE WHEN d.day < ?3 THEN 0 ELSE 1 END AS bucket,
          SUM(MAX(d.variance_paise, 0)) AS cashOver, SUM(MAX(-d.variance_paise, 0)) AS cashShort
        FROM invoice_cash_close_draft AS d
        WHERE d.branch_id = ?1 AND d.source = ?4 AND d.day < ?2
          AND d.revision = (SELECT MAX(x.revision) FROM invoice_cash_close_draft AS x
            WHERE x.source = d.source AND x.branch_id = d.branch_id AND x.day = d.day)
          AND EXISTS (SELECT 1 FROM invoice_cash_close_approval AS a WHERE a.draft_id = d.id)
        GROUP BY bucket`).bind(branch, start, financialYearStart, env.BILLING_SOURCE),
      env.DB.prepare(`
        SELECT CASE WHEN credited_on < ?3 THEN 0 ELSE 1 END AS bucket, SUM(amount_paise) AS amount
        FROM invoice_cash_deposit_evidence
        WHERE branch_id = ?1 AND source = ?4 AND voided_at IS NULL AND credited_on < ?2
        GROUP BY bucket`).bind(branch, start, financialYearStart, env.BILLING_SOURCE),
      env.DB.prepare(`
        SELECT CASE WHEN billed_on < ?3 THEN 0 ELSE 1 END AS bucket, category,
          SUM(total_paise) AS total, SUM(COALESCE(gst_paise, 0)) AS gst
        FROM invoice_supplier_bill
        WHERE branch_id = ?1 AND source = ?4 AND voided_at IS NULL AND billed_on < ?2
        GROUP BY bucket, category`).bind(branch, start, financialYearStart, env.BILLING_SOURCE),
      env.DB.prepare(`
        SELECT CASE WHEN p.paid_on < ?3 THEN 0 ELSE 1 END AS bucket, SUM(p.amount_paise) AS amount,
          SUM(CASE WHEN p.method = 'cash' THEN p.amount_paise ELSE 0 END) AS cash
        FROM invoice_supplier_payment AS p JOIN invoice_supplier_bill AS b ON b.id = p.bill_id
        WHERE b.branch_id = ?1 AND b.source = ?4 AND p.voided_at IS NULL AND p.paid_on < ?2
        GROUP BY bucket`).bind(branch, start, financialYearStart, env.BILLING_SOURCE),
      env.DB.prepare(`
        SELECT CASE WHEN e.entry_date < ?3 THEN 0 ELSE 1 END AS bucket,
          l.value ->> '$.account' AS account, SUM(l.value ->> '$.debit') AS debit,
          SUM(l.value ->> '$.credit') AS credit
        FROM invoice_journal_entry AS e CROSS JOIN json_each(e.lines) AS l
        WHERE e.branch_id = ?1 AND e.entry_date < ?2 GROUP BY bucket, account`).bind(
        branch,
        start,
        financialYearStart,
      ),
    ])

  let results = await read()
  let invoiceRows = (results[0]?.results ?? []) as InvoiceSums[]
  if (invoiceRows.some((row) => row.unindexed > 0)) {
    // Index older split invoices (ingested before 0039), then read again.
    const { results: pending } = await env.DB.prepare(`
      SELECT i.id, i.branch_id, i.invoice_number, i.issued_at, i.total_paise, i.snapshot_hash,
        i.snapshot_key
      FROM issued_invoice AS i JOIN invoice_register_fact AS f ON f.invoice_id = i.id
      WHERE i.branch_id = ?1 AND f.has_split_payment = 1 AND date(i.issued_at, '+330 minutes') < ?2
        AND (SELECT COUNT(*) FROM invoice_payment_tender AS t WHERE t.invoice_id = i.id) <> 2
      LIMIT ?3`)
      .bind(branch, start, INDEX_BATCH)
      .all<SnapshotRow>()
    for (const invoice of pending) await indexTenders(env, invoice)
    results = await read()
    invoiceRows = (results[0]?.results ?? []) as InvoiceSums[]
  }

  const buckets = [emptyAggregates(), emptyAggregates()] as const
  const notes = { missingFacts: 0, provisional: 0, unindexed: 0 }
  const rows = <T>(index: number) => (results[index]?.results ?? []) as (T & Bucketed)[]
  for (const row of invoiceRows) {
    const sums = buckets[row.bucket]
    notes.missingFacts += row.missingFacts
    notes.provisional += row.provisional
    notes.unindexed += row.unindexed
    sums.serviceTaxablePaise = row.serviceTaxable
    sums.membershipTaxablePaise = row.membershipTaxable
    sums.invoiceCgstPaise = row.cgst
    sums.invoiceSgstPaise = row.sgst
    sums.receiptsPaise = row.receipts
    sums.cashReceiptsPaise = row.cashReceipts
    sums.invoiceRoundingCreditPaise = row.roundingCredit
    sums.invoiceRoundingDebitPaise = row.roundingDebit
  }
  type NoteSums = {
    provisional: number
    taxable: number
    cgst: number
    sgst: number
    amount: number
    roundingCredit: number
    roundingDebit: number
  }
  for (const row of rows<NoteSums>(1)) {
    const sums = buckets[row.bucket]
    notes.provisional += row.provisional
    sums.creditTaxablePaise = row.taxable
    sums.creditCgstPaise = row.cgst
    sums.creditSgstPaise = row.sgst
    sums.creditAmountPaise = row.amount
    sums.creditRoundingCreditPaise = row.roundingCredit
    sums.creditRoundingDebitPaise = row.roundingDebit
  }
  for (const row of rows<{ amount: number; cash: number }>(2)) {
    buckets[row.bucket].payoutPaise = row.amount
    buckets[row.bucket].cashPayoutPaise = row.cash
  }
  for (const row of rows<{ cashOver: number; cashShort: number }>(3)) {
    buckets[row.bucket].cashOverPaise = row.cashOver
    buckets[row.bucket].cashShortPaise = row.cashShort
  }
  for (const row of rows<{ amount: number }>(4)) buckets[row.bucket].depositPaise = row.amount
  for (const row of rows<{ category: keyof BookAggregates['bills']; total: number; gst: number }>(
    5,
  )) {
    buckets[row.bucket].bills[row.category] = { totalPaise: row.total, gstPaise: row.gst }
  }
  for (const row of rows<{ amount: number; cash: number }>(6)) {
    buckets[row.bucket].supplierPaidPaise = row.amount
    buckets[row.bucket].cashSupplierPaidPaise = row.cash
  }
  for (const row of rows<{ account: string; debit: number; credit: number }>(7)) {
    buckets[row.bucket].manual.set(row.account, { debit: row.debit, credit: row.credit })
  }
  return { earlier: buckets[0], year: buckets[1], notes }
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

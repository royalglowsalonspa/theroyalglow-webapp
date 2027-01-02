/************************************************************
 * Module Name  : credit-notes
 * Scope        : Data Access — credit notes (finance-platform design SM-4)
 *
 * Description  : Reads an invoice with what earlier credit notes took from
 *                each line, writes a credit note (number, lines, the gems the
 *                invoice no longer earns and the customer's lifetime value in
 *                one transaction), and reads an issued one back as the
 *                document the invoice portal stores.
 *                The arithmetic lives in @rgss/business (prepareCreditNote);
 *                migration 0048 refuses anything that breaks its rules.
 ************************************************************/

import type { CreditNoteDocument, CreditNoteReason } from '@rgss/types'
import { sql } from 'drizzle-orm'
import { db } from '../index'
import { customerStatsRefreshSql } from './customer-stats'
import { isConstraintViolation, SQLSTATE } from './driver-errors'

/**
 * Why a credit note write was refused by the database, when it was one of the
 * expected races: the same request issued concurrently (`replay`), or another
 * credit note took part of a line first (`line_taken`).
 */
export function creditNoteWriteConflict(
  error: unknown,
): 'replay' | 'line_taken' | 'minutes_in_use' | null {
  if (isConstraintViolation(error, SQLSTATE.uniqueViolation, ['credit_note_request_uidx'])) {
    return 'replay'
  }
  // Another credit note of the invoice was written meanwhile: its lines, or
  // its membership's minutes, changed under this one.
  if (
    isConstraintViolation(error, SQLSTATE.checkViolation, [
      'credit_note_within_invoice',
      'membership_surrender_amount',
    ])
  ) {
    return 'line_taken'
  }
  // A membership purchase whose minutes for this refund aren't free (FD-9).
  if (isConstraintViolation(error, SQLSTATE.checkViolation, ['membership_minutes_in_use'])) {
    return 'minutes_in_use'
  }
  return null
}

type TaxReviewStatus = CreditNoteDocument['taxReviewStatus']

export type InvoiceCreditLine = {
  lineNumber: number
  invoiceItemId: string
  name: string
  sacCode: string | null
  taxVersionId: string | null
  rateBps: number | null
  taxableValuePaise: number | null
  taxPaise: number | null
  cgstPaise: number | null
  sgstPaise: number | null
  credited: { amountPaise: number; taxableValuePaise: number; cgstPaise: number; sgstPaise: number }
}

export type CreditableInvoice = {
  id: string
  branchId: string
  invoiceNumber: string
  invoiceType: string
  paymentStatus: string
  taxPointAt: Date | null
  customerId: string
  customerName: string
  customerEmail: string | null
  taxReviewStatus: TaxReviewStatus | null
  issuer: {
    name: string | null
    legalName: string | null
    gstin: string | null
    address: string | null
    state: string | null
  }
  lines: InvoiceCreditLine[]
}

type InvoiceRow = Omit<CreditableInvoice, 'issuer' | 'lines' | 'taxPointAt'> & {
  taxPointAt: string | Date | null
  issuerName: string | null
  issuerLegalName: string | null
  issuerGstin: string | null
  issuerAddress: string | null
  issuerState: string | null
}

const asDate = (value: string | Date | null) =>
  value === null ? null : value instanceof Date ? value : new Date(value)

/** The invoice a credit note is asked for, matched by id, number and branch. */
export async function readCreditableInvoice(input: {
  invoiceId: string
  branchId: string
  invoiceNumber: string
}): Promise<CreditableInvoice | null> {
  const [header, lines] = await db.batch([
    db.execute(sql`
      SELECT i.id, i.branch_id AS "branchId", i.invoice_number AS "invoiceNumber",
        i.invoice_type::text AS "invoiceType", i.payment_status::text AS "paymentStatus",
        i.tax_point_at AS "taxPointAt", i.customer_id AS "customerId",
        u.name AS "customerName", nullif(btrim(u.email), '') AS "customerEmail",
        i.tax_review_status::text AS "taxReviewStatus",
        i.issuer_name AS "issuerName", i.issuer_legal_name AS "issuerLegalName",
        i.issuer_gstin AS "issuerGstin", i.issuer_address AS "issuerAddress",
        i.issuer_state AS "issuerState"
      FROM invoice i JOIN "user" u ON u.id = i.customer_id
      WHERE i.id = ${input.invoiceId} AND i.branch_id = ${input.branchId}
        AND i.invoice_number = ${input.invoiceNumber}
    `),
    db.execute(sql`
      SELECT (row_number() OVER (ORDER BY li.display_order, li.id))::int AS "lineNumber",
        li.id AS "invoiceItemId", li.service_name_snapshot AS name, li.sac_code AS "sacCode",
        li.tax_version_id AS "taxVersionId", li.rate_bps AS "rateBps",
        li.taxable_value_paise AS "taxableValuePaise", li.tax_paise AS "taxPaise",
        li.cgst_paise AS "cgstPaise", li.sgst_paise AS "sgstPaise",
        COALESCE(c.amount, 0)::int AS "creditedAmount", COALESCE(c.taxable, 0)::int AS "creditedTaxable",
        COALESCE(c.cgst, 0)::int AS "creditedCgst", COALESCE(c.sgst, 0)::int AS "creditedSgst"
      FROM invoice_item li
      LEFT JOIN (
        SELECT ci.invoice_item_id, sum(ci.amount_paise) AS amount, sum(ci.taxable_value_paise) AS taxable,
          sum(ci.cgst_paise) AS cgst, sum(ci.sgst_paise) AS sgst
        FROM credit_note_item ci JOIN credit_note cn ON cn.id = ci.credit_note_id
        WHERE cn.invoice_id = ${input.invoiceId}
        GROUP BY ci.invoice_item_id
      ) c ON c.invoice_item_id = li.id
      WHERE li.invoice_id = ${input.invoiceId}
      ORDER BY 1
    `),
  ])
  const row = header.rows[0] as InvoiceRow | undefined
  if (!row) return null
  type LineRow = Omit<InvoiceCreditLine, 'credited'> & {
    creditedAmount: number
    creditedTaxable: number
    creditedCgst: number
    creditedSgst: number
  }
  return {
    id: row.id,
    branchId: row.branchId,
    invoiceNumber: row.invoiceNumber,
    invoiceType: row.invoiceType,
    paymentStatus: row.paymentStatus,
    taxPointAt: asDate(row.taxPointAt),
    customerId: row.customerId,
    customerName: row.customerName,
    customerEmail: row.customerEmail,
    taxReviewStatus: row.taxReviewStatus,
    issuer: {
      name: row.issuerName,
      legalName: row.issuerLegalName,
      gstin: row.issuerGstin,
      address: row.issuerAddress,
      state: row.issuerState,
    },
    lines: (lines.rows as LineRow[]).map(
      ({ creditedAmount, creditedTaxable, creditedCgst, creditedSgst, ...line }) => ({
        ...line,
        credited: {
          amountPaise: creditedAmount,
          taxableValuePaise: creditedTaxable,
          cgstPaise: creditedCgst,
          sgstPaise: creditedSgst,
        },
      }),
    ),
  }
}

/** A credit note already issued for this portal request, if any. */
export async function findCreditNoteForRequest(
  source: string,
  refundRequestId: string,
): Promise<{ id: string; invoiceId: string; amountPaise: number } | null> {
  const { rows } = await db.execute(sql`
    SELECT id, invoice_id AS "invoiceId", amount_paise AS "amountPaise"
    FROM credit_note WHERE source = ${source} AND refund_request_id = ${refundRequestId}
  `)
  return (rows[0] as { id: string; invoiceId: string; amountPaise: number } | undefined) ?? null
}

export type NewCreditNote = {
  id: string
  source: string
  refundRequestId: string
  invoice: CreditableInvoice
  financialYear: string
  reason: CreditNoteReason
  note: string
  taxPointAt: Date
  requestedBy: string
  approvedBy: string
  approvedAt: Date
  totals: {
    amountPaise: number
    taxableValuePaise: number
    cgstPaise: number
    sgstPaise: number
    gstPaise: number
  }
  lines: Array<{
    lineNumber: number
    amountPaise: number
    taxableValuePaise: number
    cgstPaise: number
    sgstPaise: number
  }>
}

/**
 * One transaction: the next number of the branch's series for the year, the
 * credit note and its lines, and the customer's lifetime value net of credit
 * notes. Migration 0048 checks the whole document at commit.
 */
export async function insertCreditNote(note: NewCreditNote): Promise<void> {
  const { invoice, totals } = note
  const byLine = new Map(invoice.lines.map((line) => [line.lineNumber, line]))
  const values = note.lines.map((credit) => {
    const line = byLine.get(credit.lineNumber)
    if (!line || line.rateBps === null)
      throw new Error(`Invoice line ${credit.lineNumber} is missing`)
    return sql`(${credit.lineNumber}::int, ${line.invoiceItemId}::text, ${line.name}::text,
      ${line.sacCode}::text, ${line.taxVersionId}::text, ${line.rateBps}::int,
      ${credit.amountPaise}::int, ${credit.taxableValuePaise}::int, ${credit.cgstPaise}::int,
      ${credit.sgstPaise}::int)`
  })
  await db.batch([
    db.execute(sql`
      WITH seq AS (
        INSERT INTO credit_note_sequence (branch_id, financial_year, last_number)
        VALUES (${invoice.branchId}, ${note.financialYear}, 1)
        ON CONFLICT (branch_id, financial_year) DO UPDATE
          SET last_number = credit_note_sequence.last_number + 1, updated_at = now()
        RETURNING last_number
      ), header AS (
        INSERT INTO credit_note (id, credit_note_number, branch_id, invoice_id, customer_id,
          customer_name, customer_email, financial_year, sequence_number, reason, note,
          tax_point_at, amount_paise, taxable_value_paise, cgst_paise, sgst_paise, gst_paise,
          tax_review_status, issuer_name, issuer_legal_name, issuer_gstin, issuer_address,
          issuer_state, source, refund_request_id, requested_by, approved_by, approved_at)
        SELECT ${note.id},
          b.invoice_prefix || '/CN' || ${note.financialYear} || '/'
            || lpad(seq.last_number::text, greatest(4, length(seq.last_number::text)), '0'),
          ${invoice.branchId}, ${invoice.id}, ${invoice.customerId}, ${invoice.customerName},
          ${invoice.customerEmail}, ${note.financialYear}, seq.last_number, ${note.reason},
          ${note.note}, ${note.taxPointAt.toISOString()}::timestamptz, ${totals.amountPaise},
          ${totals.taxableValuePaise}, ${totals.cgstPaise}, ${totals.sgstPaise}, ${totals.gstPaise},
          ${invoice.taxReviewStatus}::tax_review_status, ${invoice.issuer.name},
          ${invoice.issuer.legalName}, ${invoice.issuer.gstin}, ${invoice.issuer.address},
          ${invoice.issuer.state}, ${note.source}, ${note.refundRequestId}, ${note.requestedBy},
          ${note.approvedBy}, ${note.approvedAt.toISOString()}::timestamptz
        FROM seq CROSS JOIN branch b WHERE b.id = ${invoice.branchId}
        RETURNING id
      )
      INSERT INTO credit_note_item (credit_note_id, line_number, invoice_item_id,
        service_name_snapshot, sac_code, tax_version_id, rate_bps, amount_paise,
        taxable_value_paise, cgst_paise, sgst_paise)
      SELECT header.id, v.line_number, v.invoice_item_id, v.name, v.sac_code, v.tax_version_id,
        v.rate_bps, v.amount_paise, v.taxable_value_paise, v.cgst_paise, v.sgst_paise
      FROM header CROSS JOIN (VALUES ${sql.join(values, sql`, `)}) AS v(line_number,
        invoice_item_id, name, sac_code, tax_version_id, rate_bps, amount_paise,
        taxable_value_paise, cgst_paise, sgst_paise)
    `),
    // FD-4: the invoice's gems batch keeps what the invoice earns net of its
    // credit notes; the unspent difference is taken back. The account is
    // locked first, as every gems write does; 0052 checks the amount.
    db.execute(sql`
      SELECT la.id FROM loyalty_account la
      WHERE la.id IN (SELECT e.loyalty_account_id FROM loyalty_transaction e
                       WHERE e.invoice_id = ${invoice.id} AND e.type = 'earned')
      ORDER BY la.id FOR UPDATE
    `),
    // FD-9: a credit note on a membership purchase takes the minutes its money
    // bought out of the membership; 0054 checks the minutes and refuses them
    // when they aren't free, and cancels a membership left with none.
    db.execute(sql`
      INSERT INTO membership_surrender (credit_note_id, spa_membership_id, minutes, amount_paise)
      SELECT cn.id, m.id, d.due::int, cn.amount_paise
      FROM credit_note cn
      JOIN spa_membership m ON m.invoice_id = cn.invoice_id
      CROSS JOIN LATERAL (SELECT membership_surrender_due(m.id) AS due) d
      WHERE cn.id = ${note.id} AND d.due > 0
    `),
    db.execute(sql`
      WITH reversed AS (
        INSERT INTO loyalty_transaction (id, loyalty_account_id, type, gems_amount, batch_id,
          credit_note_id, invoice_id, branch_id, description, created_at)
        SELECT gen_random_uuid()::text, e.loyalty_account_id, 'reversed', -d.due::int, e.id,
          cn.id, e.invoice_id, e.branch_id,
          'Reversed: credit note ' || cn.credit_note_number || ' on invoice ' || i.invoice_number,
          now()
        FROM credit_note cn
        JOIN invoice i ON i.id = cn.invoice_id
        JOIN loyalty_transaction e ON e.invoice_id = cn.invoice_id AND e.type = 'earned'
        CROSS JOIN LATERAL (SELECT loyalty_reversal_due(e.id) AS due) d
        WHERE cn.id = ${note.id} AND d.due > 0
        RETURNING loyalty_account_id, gems_amount
      )
      UPDATE loyalty_account la
         SET gems_balance = la.gems_balance + r.amount, updated_at = now()
        FROM (SELECT loyalty_account_id, sum(gems_amount)::int AS amount
                FROM reversed GROUP BY loyalty_account_id) r
       WHERE la.id = r.loyalty_account_id
    `),
    db.execute(customerStatsRefreshSql([invoice.customerId])),
  ])
}

/** The gems a credit note took back from its invoice's batch (FD-4); 0 when none. */
export async function readCreditNoteGemsReversed(creditNoteId: string): Promise<number> {
  const { rows } = await db.execute(sql`
    SELECT coalesce(-sum(gems_amount), 0)::int AS gems FROM loyalty_transaction
    WHERE credit_note_id = ${creditNoteId} AND type::text = 'reversed'
  `)
  return (rows[0] as { gems: number } | undefined)?.gems ?? 0
}

export type InvoiceCreditNote = {
  id: string
  creditNoteNumber: string
  taxPointAt: Date
  reason: CreditNoteReason
  note: string
  amountPaise: number
  taxableValuePaise: number
  gstPaise: number
  approvedBy: string
  /** Unspent gems of the invoice the credit note took back (FD-4). */
  gemsReversed: number
}

/** The credit notes issued against one of the branch's invoices, oldest first. */
export async function listInvoiceCreditNotes(
  invoiceId: string,
  branchId: string,
): Promise<InvoiceCreditNote[]> {
  const { rows } = await db.execute(sql`
    SELECT cn.id, cn.credit_note_number AS "creditNoteNumber", cn.tax_point_at AS "taxPointAt",
      cn.reason, cn.note, cn.amount_paise AS "amountPaise",
      cn.taxable_value_paise AS "taxableValuePaise", cn.gst_paise AS "gstPaise",
      cn.approved_by AS "approvedBy",
      coalesce((SELECT -sum(lt.gems_amount) FROM loyalty_transaction lt
                 WHERE lt.credit_note_id = cn.id AND lt.type::text = 'reversed'), 0)::int
        AS "gemsReversed"
    FROM credit_note cn WHERE cn.invoice_id = ${invoiceId} AND cn.branch_id = ${branchId}
    ORDER BY cn.tax_point_at, cn.sequence_number
  `)
  return (rows as Array<Omit<InvoiceCreditNote, 'taxPointAt'> & { taxPointAt: string | Date }>).map(
    (row) => ({ ...row, taxPointAt: asDate(row.taxPointAt) as Date }),
  )
}

type DocumentRow = {
  id: string
  number: string
  branchId: string
  invoiceId: string
  invoiceNumber: string
  invoiceIssuedAt: string | Date
  issuedAt: string | Date
  financialYear: string
  sequenceNumber: number
  reason: CreditNoteReason
  note: string
  taxReviewStatus: TaxReviewStatus
  refundRequestId: string
  sellerName: string
  sellerLegalName: string | null
  sellerGstin: string | null
  sellerAddress: string | null
  sellerState: string | null
  customerName: string
  customerEmail: string | null
  amountPaise: number
  taxableValuePaise: number
  cgstPaise: number
  sgstPaise: number
  gstPaise: number
}

const iso = (value: string | Date) =>
  (value instanceof Date ? value : new Date(value)).toISOString()

/** The issued credit note as the invoice portal stores it. */
export async function readCreditNoteDocument(id: string): Promise<CreditNoteDocument | null> {
  const [header, lines] = await db.batch([
    db.execute(sql`
      SELECT cn.id, cn.credit_note_number AS number, cn.branch_id AS "branchId",
        cn.invoice_id AS "invoiceId", i.invoice_number AS "invoiceNumber",
        i.tax_point_at AS "invoiceIssuedAt", cn.tax_point_at AS "issuedAt",
        cn.financial_year AS "financialYear", cn.sequence_number AS "sequenceNumber",
        cn.reason, cn.note, cn.tax_review_status::text AS "taxReviewStatus",
        cn.refund_request_id AS "refundRequestId", cn.issuer_name AS "sellerName",
        cn.issuer_legal_name AS "sellerLegalName", cn.issuer_gstin AS "sellerGstin",
        cn.issuer_address AS "sellerAddress", cn.issuer_state AS "sellerState",
        cn.customer_name AS "customerName", cn.customer_email AS "customerEmail",
        cn.amount_paise AS "amountPaise", cn.taxable_value_paise AS "taxableValuePaise",
        cn.cgst_paise AS "cgstPaise", cn.sgst_paise AS "sgstPaise", cn.gst_paise AS "gstPaise"
      FROM credit_note cn JOIN invoice i ON i.id = cn.invoice_id
      WHERE cn.id = ${id}
    `),
    db.execute(sql`
      SELECT line_number AS "lineNumber", service_name_snapshot AS name, sac_code AS "sacCode",
        rate_bps AS "rateBps", amount_paise AS "amountPaise",
        taxable_value_paise AS "taxableValuePaise", cgst_paise AS "cgstPaise",
        sgst_paise AS "sgstPaise"
      FROM credit_note_item WHERE credit_note_id = ${id} ORDER BY line_number
    `),
  ])
  const row = header.rows[0] as DocumentRow | undefined
  if (!row) return null
  return {
    id: row.id,
    number: row.number,
    branchId: row.branchId,
    invoiceId: row.invoiceId,
    invoiceNumber: row.invoiceNumber,
    invoiceIssuedAt: iso(row.invoiceIssuedAt),
    issuedAt: iso(row.issuedAt),
    financialYear: row.financialYear,
    sequenceNumber: row.sequenceNumber,
    reason: row.reason,
    note: row.note,
    taxReviewStatus: row.taxReviewStatus,
    refundRequestId: row.refundRequestId,
    seller: {
      name: row.sellerName,
      legalName: row.sellerLegalName,
      gstin: row.sellerGstin,
      addressLines: row.sellerAddress ? row.sellerAddress.split('\n') : [],
      state: row.sellerState,
    },
    customer: { name: row.customerName, email: row.customerEmail },
    lines: lines.rows as CreditNoteDocument['lines'],
    totals: {
      amountPaise: row.amountPaise,
      taxableValuePaise: row.taxableValuePaise,
      cgstPaise: row.cgstPaise,
      sgstPaise: row.sgstPaise,
      gstPaise: row.gstPaise,
    },
  }
}

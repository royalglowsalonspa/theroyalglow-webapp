/************************************************************
 * Module Name  : credit-note
 * Scope        : Database Schema — credit notes (CGST Act s.34)
 *
 * Description  : A credit note reduces an issued invoice. It is the only way
 *                an invoice's amount or tax is corrected: invoices never
 *                change. The invoice portal asks for one after the branch
 *                Owner approves a refund (finance-platform design SM-3 to
 *                SM-5); Admin issues it here, numbered in its own series per
 *                branch and financial year.
 *
 * Responsibilities :
 * - credit_note: the issued document, with the issuer copied from its invoice.
 *   Immutable (migration 0048). The refund request id is its idempotency key.
 * - credit_note_item: what it takes from each invoice line, taxed at the
 *   line's stored rate. A line's credits never exceed it (0048).
 * - credit_note_sequence: the last number per branch and financial year.
 * - membership_surrender: the minutes a credit note on a membership purchase
 *   takes out of the membership (FD-9, migration 0054).
 ************************************************************/

import { sql } from 'drizzle-orm'
import {
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core'
import { user } from './auth'
import { branch } from './branch'
import { taxReviewStatusEnum } from './enums'
import { invoice, invoiceItem } from './invoice'
import { spaMembership } from './membership'
import { branchTaxVersion } from './tax'

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' })

export const creditNoteSequence = pgTable(
  'credit_note_sequence',
  {
    branchId: text('branch_id')
      .notNull()
      .references(() => branch.id, { onDelete: 'restrict' }),
    // Indian financial year as "2627" (1 April 2026 – 31 March 2027, IST).
    financialYear: text('financial_year').notNull(),
    lastNumber: integer('last_number').notNull(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.branchId, table.financialYear] }),
    check('credit_note_sequence_financial_year_check', sql`financial_year ~ '^[0-9]{4}$'`),
    check('credit_note_sequence_last_number_check', sql`last_number > 0`),
  ],
)

export const creditNote = pgTable(
  'credit_note',
  {
    id: text('id').primaryKey(),
    // "RS/CN2627/0012": the branch's invoice prefix, the year, the sequence.
    creditNoteNumber: text('credit_note_number').notNull().unique(),
    branchId: text('branch_id')
      .notNull()
      .references(() => branch.id, { onDelete: 'restrict' }),
    invoiceId: text('invoice_id').notNull(),
    customerId: text('customer_id')
      .notNull()
      .references(() => user.id, { onDelete: 'restrict' }),
    // The recipient as printed on the credit note when it was issued.
    customerName: text('customer_name').notNull(),
    customerEmail: text('customer_email'),
    financialYear: text('financial_year').notNull(),
    sequenceNumber: integer('sequence_number').notNull(),
    // deficient_service | excess_charged (both reduce GST under s.34(1)).
    reason: text('reason').notNull(),
    note: text('note').notNull(),
    // The credit note's own tax point: its GST is reduced in this month.
    taxPointAt: timestamptz('tax_point_at').notNull(),
    amountPaise: integer('amount_paise').notNull(),
    taxableValuePaise: integer('taxable_value_paise').notNull(),
    cgstPaise: integer('cgst_paise').notNull(),
    sgstPaise: integer('sgst_paise').notNull(),
    gstPaise: integer('gst_paise').notNull(),
    // Copied from the invoice: a test invoice gives a test credit note.
    taxReviewStatus: taxReviewStatusEnum('tax_review_status').notNull(),
    issuerName: text('issuer_name').notNull(),
    issuerLegalName: text('issuer_legal_name'),
    issuerGstin: text('issuer_gstin'),
    issuerAddress: text('issuer_address'),
    issuerState: text('issuer_state'),
    // The invoice portal that asked (its billing source) and its refund request.
    source: text('source').notNull(),
    refundRequestId: text('refund_request_id').notNull(),
    requestedBy: text('requested_by').notNull(),
    approvedBy: text('approved_by').notNull(),
    approvedAt: timestamptz('approved_at').notNull(),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'credit_note_invoice_branch_fk',
      columns: [table.invoiceId, table.branchId],
      foreignColumns: [invoice.id, invoice.branchId],
    }).onDelete('restrict'),
    uniqueIndex('credit_note_request_uidx').on(table.source, table.refundRequestId),
    uniqueIndex('credit_note_sequence_uidx').on(
      table.branchId,
      table.financialYear,
      table.sequenceNumber,
    ),
    index('credit_note_invoice_idx').on(table.invoiceId),
    index('credit_note_customer_idx').on(table.customerId),
    index('credit_note_branch_tax_point_idx').on(table.branchId, table.taxPointAt),
    check(
      'credit_note_number_check',
      sql`length(credit_note_number) <= 16 AND credit_note_number ~ '^[A-Z0-9]{1,4}/CN[0-9]{4}/[0-9]{4,}$'`,
    ),
    check('credit_note_financial_year_check', sql`financial_year ~ '^[0-9]{4}$'`),
    check('credit_note_sequence_number_check', sql`sequence_number > 0`),
    check('credit_note_reason_check', sql`reason IN ('deficient_service', 'excess_charged')`),
    check('credit_note_note_check', sql`note = btrim(note) AND length(note) BETWEEN 1 AND 500`),
    check(
      'credit_note_amounts_check',
      sql`amount_paise > 0 AND taxable_value_paise >= 0 AND cgst_paise >= 0 AND sgst_paise >= 0
        AND gst_paise = cgst_paise + sgst_paise AND amount_paise = taxable_value_paise + gst_paise`,
    ),
  ],
)

export const creditNoteItem = pgTable(
  'credit_note_item',
  {
    creditNoteId: text('credit_note_id')
      .notNull()
      .references(() => creditNote.id, { onDelete: 'restrict' }),
    // The invoice line's position (1-based, in invoice order).
    lineNumber: integer('line_number').notNull(),
    invoiceItemId: text('invoice_item_id')
      .notNull()
      .references(() => invoiceItem.id, { onDelete: 'restrict' }),
    serviceNameSnapshot: text('service_name_snapshot').notNull(),
    sacCode: text('sac_code'),
    taxVersionId: text('tax_version_id').references(() => branchTaxVersion.id, {
      onDelete: 'restrict',
    }),
    rateBps: integer('rate_bps').notNull(),
    amountPaise: integer('amount_paise').notNull(),
    taxableValuePaise: integer('taxable_value_paise').notNull(),
    cgstPaise: integer('cgst_paise').notNull(),
    sgstPaise: integer('sgst_paise').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.creditNoteId, table.lineNumber] }),
    uniqueIndex('credit_note_item_line_uidx').on(table.creditNoteId, table.invoiceItemId),
    index('credit_note_item_invoice_item_idx').on(table.invoiceItemId),
    check('credit_note_item_line_number_check', sql`line_number BETWEEN 1 AND 60`),
    check('credit_note_item_rate_check', sql`rate_bps BETWEEN 0 AND 2800`),
    check(
      'credit_note_item_amounts_check',
      sql`amount_paise > 0 AND taxable_value_paise >= 0 AND cgst_paise >= 0 AND sgst_paise >= 0
        AND amount_paise = taxable_value_paise + cgst_paise + sgst_paise`,
    ),
  ],
)

// The minutes a credit note on a membership purchase takes out of the
// membership (finance-platform FD-9): the minutes its money bought, at the
// membership's own price per minute, rounded up, from the minutes still free.
// One row per credit note, written in its transaction and never changed
// (migration 0054).
export const membershipSurrender = pgTable(
  'membership_surrender',
  {
    creditNoteId: text('credit_note_id')
      .primaryKey()
      .references(() => creditNote.id, { onDelete: 'restrict' }),
    spaMembershipId: text('spa_membership_id')
      .notNull()
      .references(() => spaMembership.id, { onDelete: 'restrict' }),
    minutes: integer('minutes').notNull(),
    amountPaise: integer('amount_paise').notNull(),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (table) => [
    index('membership_surrender_membership_idx').on(table.spaMembershipId),
    check('membership_surrender_minutes_check', sql`minutes > 0 AND amount_paise > 0`),
  ],
)

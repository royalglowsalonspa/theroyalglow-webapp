/************************************************************
 * Author       : KATABATHUNI BOSE
 * Date         : Created - 04-06-2026 & Updated - 04-06-2026
 *
 * Project      : theroyalglow-webapp
 * Module Name  : system
 * Scope        : Database Schema — System
 *
 * Description  : Defines system-level tables for daily/monthly reporting,
 *                audit logging, and application configuration settings.
 *
 * Responsibilities :
 * - Define daily_sales_summary for nightly revenue aggregation
 * - Define monthly_gst_summary for GST filing support
 * - Define audit_log for tracking all entity mutations
 * - Define system_setting for application-wide configuration (JSON values)
 * - Define realtime_revocation, the outbox of realtime token revocations
 *
 * Features / Functionality :
 * - Revenue split by payment method and service type (salon/spa/membership)
 * - Unique constraint on (date, branch) for idempotent daily summary upserts
 * - Audit log captures old/new values as JSONB for full change history
 * - System settings store structured config (GST rate, gems rules, etc.)
 *
 * Tech Stack   : TypeScript, Drizzle ORM, PostgreSQL
 * Layer        : Data Access
 *
 * Dependencies : drizzle-orm/pg-core, nanoid, ./auth, ./branch, ./enums
 *
 * Notes        : Daily summaries are built by QStash nightly-sales-summary job.
 *                Monthly GST summaries are built by QStash monthly-gst-summary job.
 ************************************************************/

import { sql } from 'drizzle-orm'
import {
  check,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
} from 'drizzle-orm/pg-core'
import { nanoid } from 'nanoid'
import { user } from './auth'
import { branch } from './branch'
import { auditActionEnum, realtimeRevocationOutcomeEnum } from './enums'

export const dailySalesSummary = pgTable(
  'daily_sales_summary',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => nanoid()),
    date: date('date', { mode: 'date' }).notNull(),
    branchId: text('branch_id')
      .notNull()
      .references(() => branch.id, { onDelete: 'restrict' }),
    totalBookings: integer('total_bookings').notNull().default(0),
    completedBookings: integer('completed_bookings').notNull().default(0),
    cancelledBookings: integer('cancelled_bookings').notNull().default(0),
    noShowBookings: integer('no_show_bookings').notNull().default(0),
    walkinBookings: integer('walkin_bookings').notNull().default(0),
    totalRevenuePaise: integer('total_revenue_paise').notNull().default(0),
    // Service-type revenue split (Phase 6, additive + nullable). Populated by the
    // nightly sales summary job so /admin/reports can show salon vs spa vs
    // membership revenue. Nullable for backward compatibility with existing rows.
    salonRevenuePaise: integer('salon_revenue_paise'),
    spaRevenuePaise: integer('spa_revenue_paise'),
    membershipRevenuePaise: integer('membership_revenue_paise'),
    cashRevenuePaise: integer('cash_revenue_paise').notNull().default(0),
    upiRevenuePaise: integer('upi_revenue_paise').notNull().default(0),
    cardRevenuePaise: integer('card_revenue_paise').notNull().default(0),
    onlineRevenuePaise: integer('online_revenue_paise').notNull().default(0),
    discountGivenPaise: integer('discount_given_paise').notNull().default(0),
    gemsRedeemedCount: integer('gems_redeemed_count').notNull().default(0),
    newCustomers: integer('new_customers').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [unique('daily_sales_summary_date_branch_id_unique').on(table.date, table.branchId)],
)

// One row per month, branch, issuer GSTIN and SAC code (multi-branch R6.5),
// aggregated from the stored invoice amounts, never from current rates. The
// issuer GSTIN is null for a branch without one (pre-launch test invoices).
// The amounts are net of the credit notes issued in the month (CGST Act
// s.34(2)); the credited_* columns show what they took off, so the invoiced
// amount is the net plus the credited.
export const monthlyGstSummary = pgTable(
  'monthly_gst_summary',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => nanoid()),
    month: text('month').notNull(),
    branchId: text('branch_id').references(() => branch.id, { onDelete: 'cascade' }),
    issuerGstin: text('issuer_gstin'),
    taxableValuePaise: integer('taxable_value_paise').notNull().default(0),
    gstAmountPaise: integer('gst_amount_paise').notNull().default(0),
    cgstPaise: integer('cgst_paise').notNull().default(0),
    sgstPaise: integer('sgst_paise').notNull().default(0),
    invoiceCount: integer('invoice_count').notNull().default(0),
    creditNoteCount: integer('credit_note_count').notNull().default(0),
    creditedTaxableValuePaise: integer('credited_taxable_value_paise').notNull().default(0),
    creditedGstAmountPaise: integer('credited_gst_amount_paise').notNull().default(0),
    sacCode: text('sac_code').notNull().default('999721'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    unique('monthly_gst_summary_month_branch_issuer_sac_unique')
      .on(table.month, table.branchId, table.issuerGstin, table.sacCode)
      .nullsNotDistinct(),
  ],
)

export const auditLog = pgTable(
  'audit_log',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => nanoid()),
    actorId: text('actor_id')
      .notNull()
      .references(() => user.id, { onDelete: 'restrict' }),
    action: auditActionEnum('action').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    // The branch the audited action belongs to; null for actions across all
    // branches. Deliberately no foreign key: audit history must outlive a
    // deleted branch, and a restricting key would block deleting any branch
    // that had an audited action.
    branchId: text('branch_id'),
    oldValues: jsonb('old_values'),
    newValues: jsonb('new_values'),
    ipAddress: text('ip_address'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    index('audit_log_entity_type_entity_id_idx').on(table.entityType, table.entityId),
    index('audit_log_actor_id_created_at_idx').on(table.actorId, table.createdAt),
    index('audit_log_branch_id_created_at_idx').on(table.branchId, table.createdAt),
  ],
)

export const systemSetting = pgTable('system_setting', {
  id: text('id')
    .primaryKey()
    .$defaultFn(() => nanoid()),
  key: text('key').notNull().unique(),
  value: jsonb('value').notNull(),
  description: text('description'),
  updatedBy: text('updated_by').references(() => user.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
})

// Realtime tokens to revoke after a role or branch change (multi-branch R2.6).
// Written in the same transaction as the change, so the intent can't be lost;
// the admin portal then asks Ably to revoke and records how it ended. A row
// with no outcome is still pending and is retried.
export const realtimeRevocation = pgTable(
  'realtime_revocation',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => nanoid()),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    requestedAt: timestamp('requested_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
    attempts: integer('attempts').notNull().default(0),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true, mode: 'date' }),
    lastError: text('last_error'),
    outcome: realtimeRevocationOutcomeEnum('outcome'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true, mode: 'date' }),
  },
  (table) => [
    index('realtime_revocation_pending_idx').on(table.requestedAt).where(sql`resolved_at IS NULL`),
    index('realtime_revocation_user_id_idx').on(table.userId),
    // Resolved means both: how it ended and when.
    check('realtime_revocation_resolved_check', sql`(outcome IS NULL) = (resolved_at IS NULL)`),
  ],
)

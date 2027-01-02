/************************************************************
 * Module Name  : invoice-portal
 * Scope        : Database Schema — invoice portal (invoice.theroyalglow.in)
 *
 * Description  : What the admin portal manages for the invoice portal, per
 *                branch. Who may use the portal travels in the signed staff
 *                roster (Admin job invoice-staff-roster): each branch's Owner
 *                and Manager, its chartered accountants below, and the
 *                Developer at every branch.
 *
 * Responsibilities :
 * - branch_accountant: chartered accountants (CAs) with read-only portal
 *   access to one branch, added by the Google address they sign in with.
 *   They get no admin portal access. The branch's Owner or the Developer
 *   adds and removes them in Users & Roles.
 * - invoice_portal_branch: when the invoice portal took over a branch's
 *   customer invoice emails (null: Admin still sends them). Developer only.
 ************************************************************/

import { sql } from 'drizzle-orm'
import { check, index, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core'
import { user } from './auth'
import { branch } from './branch'

export const branchAccountant = pgTable(
  'branch_accountant',
  {
    branchId: text('branch_id')
      .notNull()
      .references(() => branch.id, { onDelete: 'cascade' }),
    // The Google sign-in address, trimmed and lower-case.
    email: text('email').notNull(),
    // Optional label for the people managing access, e.g. the CA firm.
    name: text('name'),
    addedBy: text('added_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.branchId, table.email] }),
    check(
      'branch_accountant_email_check',
      sql`email = lower(btrim(email)) AND length(email) <= 254
        AND email ~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$'`,
    ),
    check(
      'branch_accountant_name_check',
      sql`name IS NULL OR (name = btrim(name) AND length(name) BETWEEN 1 AND 120)`,
    ),
    index('branch_accountant_email_idx').on(table.email),
  ],
)

export const invoicePortalBranch = pgTable('invoice_portal_branch', {
  branchId: text('branch_id')
    .primaryKey()
    .references(() => branch.id, { onDelete: 'cascade' }),
  // Invoices issued at or after this instant are emailed by the invoice
  // portal. Each invoice records its sender when issued, so changing this
  // never moves an invoice already issued.
  automaticEmailFrom: timestamp('automatic_email_from', { withTimezone: true, mode: 'date' }),
  updatedBy: text('updated_by').references(() => user.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
})

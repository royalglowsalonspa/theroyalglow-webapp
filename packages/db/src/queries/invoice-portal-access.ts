/************************************************************
 * Module Name  : invoice-portal-access
 * Scope        : Data Access — what Admin manages for invoice.theroyalglow.in
 *
 * Description  : A branch's chartered accountants (read-only invoice portal
 *                access) and when the invoice portal took over its customer
 *                invoice emails. Each write and its audit entry are one
 *                statement, so they commit together; the caller has already
 *                checked the actor's authority at the branch.
 *
 * Responsibilities :
 * - getInvoicePortalBranchAccess(branchId) → accountants + email ownership
 * - addBranchAccountant / removeBranchAccountant (audited, idempotent)
 * - setInvoiceAutomaticEmail (audited)
 * - getInvoiceAutomaticEmailFrom(branchId), for checkout
 *
 * Notes        : The cap per branch is checked against the statement's
 *                snapshot, so two concurrent adds can pass it together. The
 *                roster publisher sends only the first
 *                INVOICE_ACCOUNTANTS_PER_BRANCH per branch, so the roster stays
 *                valid either way.
 ************************************************************/

import { INVOICE_ACCOUNTANTS_PER_BRANCH } from '@rgss/types'
import { asc, eq, sql } from 'drizzle-orm'
import { db } from '../index'
import { user } from '../schema/auth'
import { branch } from '../schema/branch'
import { branchAccountant, invoicePortalBranch } from '../schema/invoice-portal'
import { auditLog } from '../schema/system'
import { getPeopleByIds, type PersonIdentity } from './users'

export type BranchAccountant = {
  email: string
  name: string | null
  createdAt: Date
}

export type InvoicePortalBranchAccess = {
  accountants: BranchAccountant[]
  /** Null while Admin still emails this branch's invoices. */
  automaticEmailFrom: Date | null
}

export async function getInvoicePortalBranchAccess(
  branchId: string,
): Promise<InvoicePortalBranchAccess> {
  const [accountants, settings] = await db.batch([
    db
      .select({
        email: branchAccountant.email,
        name: branchAccountant.name,
        createdAt: branchAccountant.createdAt,
      })
      .from(branchAccountant)
      .where(eq(branchAccountant.branchId, branchId))
      .orderBy(asc(branchAccountant.createdAt), asc(branchAccountant.email)),
    db
      .select({ automaticEmailFrom: invoicePortalBranch.automaticEmailFrom })
      .from(invoicePortalBranch)
      .where(eq(invoicePortalBranch.branchId, branchId)),
  ])
  return { accountants, automaticEmailFrom: settings[0]?.automaticEmailFrom ?? null }
}

/** When the invoice portal started emailing the branch's invoices, or null. */
export async function getInvoiceAutomaticEmailFrom(branchId: string): Promise<Date | null> {
  const [row] = await db
    .select({ automaticEmailFrom: invoicePortalBranch.automaticEmailFrom })
    .from(invoicePortalBranch)
    .where(eq(invoicePortalBranch.branchId, branchId))
  return row?.automaticEmailFrom ?? null
}

/** The branch's Owner and Manager, and the Developer: their portal access comes from Admin roles. */
export async function getInvoicePortalLeaders(branchId: string): Promise<{
  owner: PersonIdentity | null
  manager: PersonIdentity | null
  developer: PersonIdentity | null
}> {
  const [branches, developers] = await db.batch([
    db
      .select({ ownerUserId: branch.ownerUserId, managerUserId: branch.managerUserId })
      .from(branch)
      .where(eq(branch.id, branchId)),
    db.select({ id: user.id }).from(user).where(eq(user.role, 'developer')).limit(1),
  ])
  const ids = {
    owner: branches[0]?.ownerUserId ?? null,
    manager: branches[0]?.managerUserId ?? null,
    developer: developers[0]?.id ?? null,
  }
  const people = await getPeopleByIds(Object.values(ids).filter((id): id is string => id !== null))
  const person = (id: string | null) => (id ? (people.find((p) => p.id === id) ?? null) : null)
  return {
    owner: person(ids.owner),
    manager: person(ids.manager),
    developer: person(ids.developer),
  }
}

export type AccountantChange = 'added' | 'unchanged' | 'limit'

/**
 * Give a chartered accountant read-only access to a branch. Repeating it
 * changes nothing; the branch keeps at most INVOICE_ACCOUNTANTS_PER_BRANCH.
 */
export async function addBranchAccountant(input: {
  branchId: string
  email: string
  name: string | null
  actorId: string
}): Promise<AccountantChange> {
  const { branchId, email, name, actorId } = input
  const { rows } = await db.execute<{ outcome: AccountantChange }>(sql`
    WITH existing AS (
      SELECT 1 FROM ${branchAccountant}
      WHERE ${branchAccountant.branchId} = ${branchId} AND ${branchAccountant.email} = ${email}
    ), room AS (
      SELECT count(*) < ${INVOICE_ACCOUNTANTS_PER_BRANCH}::int AS ok FROM ${branchAccountant}
      WHERE ${branchAccountant.branchId} = ${branchId}
    ), added AS (
      INSERT INTO ${branchAccountant} (branch_id, email, name, added_by)
      SELECT ${branchId}::text, ${email}::text, ${name}::text, ${actorId}::text
      WHERE NOT EXISTS (SELECT 1 FROM existing) AND (SELECT ok FROM room)
      ON CONFLICT DO NOTHING
      RETURNING email
    ), audited AS (
      INSERT INTO ${auditLog} (id, actor_id, action, entity_type, entity_id, branch_id, new_values)
      SELECT gen_random_uuid()::text, ${actorId}::text, 'create'::audit_action,
        'branch_accountant', ${email}::text, ${branchId}::text,
        jsonb_build_object('email', ${email}::text, 'name', ${name}::text)
      FROM added
    )
    SELECT CASE
      WHEN EXISTS (SELECT 1 FROM added) THEN 'added'
      WHEN EXISTS (SELECT 1 FROM existing) THEN 'unchanged'
      WHEN NOT (SELECT ok FROM room) THEN 'limit'
      ELSE 'unchanged' END AS outcome
  `)
  return rows[0]?.outcome ?? 'unchanged'
}

/** Remove a chartered accountant's access to a branch. False when absent. */
export async function removeBranchAccountant(input: {
  branchId: string
  email: string
  actorId: string
}): Promise<boolean> {
  const { branchId, email, actorId } = input
  const { rows } = await db.execute<{ email: string }>(sql`
    WITH removed AS (
      DELETE FROM ${branchAccountant}
      WHERE ${branchAccountant.branchId} = ${branchId} AND ${branchAccountant.email} = ${email}
      RETURNING email, name
    ), audited AS (
      INSERT INTO ${auditLog} (id, actor_id, action, entity_type, entity_id, branch_id, old_values)
      SELECT gen_random_uuid()::text, ${actorId}::text, 'delete'::audit_action,
        'branch_accountant', email, ${branchId}::text, jsonb_build_object('email', email, 'name', name)
      FROM removed
    )
    SELECT email FROM removed
  `)
  return rows.length > 0
}

/**
 * Switch the branch's customer invoice emails to the invoice portal from now
 * (`enabled`), or back to Admin. Each invoice keeps the sender it was issued
 * with. Returns the instant now in force, or null.
 */
export async function setInvoiceAutomaticEmail(input: {
  branchId: string
  enabled: boolean
  actorId: string
}): Promise<Date | null> {
  const { branchId, enabled, actorId } = input
  const { rows } = await db.execute<{ from: string | Date | null }>(sql`
    WITH before AS (
      SELECT ${invoicePortalBranch.automaticEmailFrom} AS value FROM ${invoicePortalBranch}
      WHERE ${invoicePortalBranch.branchId} = ${branchId}
    ), saved AS (
      INSERT INTO ${invoicePortalBranch} (branch_id, automatic_email_from, updated_by, updated_at)
      VALUES (${branchId}, CASE WHEN ${enabled}::boolean THEN now() END, ${actorId}, now())
      ON CONFLICT (branch_id) DO UPDATE SET
        automatic_email_from = CASE WHEN ${enabled}::boolean
          THEN coalesce(${invoicePortalBranch.automaticEmailFrom}, now()) END,
        updated_by = excluded.updated_by, updated_at = now()
      RETURNING automatic_email_from
    ), audited AS (
      INSERT INTO ${auditLog} (id, actor_id, action, entity_type, entity_id, branch_id,
        old_values, new_values)
      SELECT gen_random_uuid()::text, ${actorId}::text, 'update'::audit_action,
        'invoice_portal_branch', ${branchId}::text, ${branchId}::text,
        jsonb_build_object('automaticEmailFrom', (SELECT value FROM before)),
        jsonb_build_object('automaticEmailFrom', saved.automatic_email_from)
      FROM saved
      WHERE saved.automatic_email_from IS DISTINCT FROM (SELECT value FROM before)
    )
    SELECT automatic_email_from AS "from" FROM saved
  `)
  const value = rows[0]?.from
  return value ? new Date(value) : null
}

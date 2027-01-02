/************************************************************
 * Module Name  : invoice-staff-roster
 * Scope        : Data Access — who may use invoice.theroyalglow.in
 *
 * Description  : One consistent read of everything the invoice portal's
 *                access list needs, with a new revision number: every branch
 *                with its name, Owner and Manager, the branch's chartered
 *                accountants, and the Developer. Owners, Managers and the
 *                Developer count only with a verified email, a linked Google
 *                account and no ban.
 ************************************************************/

import { INVOICE_ACCOUNTANTS_PER_BRANCH } from '@rgss/types'
import { and, asc, eq, exists, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '../index'
import { account, user } from '../schema/auth'
import { branch } from '../schema/branch'
import { branchAccountant } from '../schema/invoice-portal'
import { systemSetting } from '../schema/system'

const owner = alias(user, 'owner_user')
const manager = alias(user, 'manager_user')
const revisionKey = 'internal:invoice-staff-roster-revision'
/** Most branches one roster carries. The read takes one more to detect an overflow. */
export const INVOICE_ROSTER_BRANCH_LIMIT = 100

type Person = typeof user | typeof owner | typeof manager

function eligible(person: Person, role: 'owner' | 'manager' | 'developer') {
  return and(
    eq(person.role, role),
    eq(person.emailVerified, true),
    sql`${person.banned} is distinct from true`,
    exists(
      db
        .select({ id: account.id })
        .from(account)
        .where(and(eq(account.userId, person.id), eq(account.providerId, 'google'))),
    ),
  )
}

export type InvoiceRosterSource = {
  revision: unknown
  branches: {
    branchId: string
    name: string
    ownerEmail: string | null
    managerEmail: string | null
  }[]
  accountants: { branchId: string; email: string }[]
  developerEmail: string | null
}

export async function readInvoiceStaffRoster(): Promise<InvoiceRosterSource> {
  const epochMicros = sql`floor(extract(epoch from clock_timestamp()) * 1000000)::bigint`
  // The upsert locks this counter through the batch. Each later statement takes
  // a fresh READ COMMITTED snapshot after any earlier publisher commits. The
  // epoch floor keeps revisions moving forward after a normal data restore.
  const [[allocated], branches, accountants, developers] = await db.batch([
    db
      .insert(systemSetting)
      .values({ key: revisionKey, value: sql`to_jsonb(${epochMicros})` })
      .onConflictDoUpdate({
        target: systemSetting.key,
        set: {
          value: sql`to_jsonb(greatest((${systemSetting.value} #>> '{}')::bigint + 1, ${epochMicros}))`,
          updatedAt: sql`clock_timestamp()`,
        },
      })
      .returning({ revision: systemSetting.value }),
    db
      .select({
        branchId: branch.id,
        name: branch.name,
        ownerEmail: owner.email,
        managerEmail: manager.email,
      })
      .from(branch)
      .leftJoin(owner, and(eq(owner.id, branch.ownerUserId), eligible(owner, 'owner')))
      .leftJoin(manager, and(eq(manager.id, branch.managerUserId), eligible(manager, 'manager')))
      .orderBy(asc(branch.id))
      .limit(INVOICE_ROSTER_BRANCH_LIMIT + 1),
    // The earliest-added accountants within the cap; see invoice-portal-access.
    db.execute<{ branchId: string; email: string }>(sql`
      SELECT branch_id AS "branchId", email FROM (
        SELECT ${branchAccountant.branchId}, ${branchAccountant.email},
          row_number() OVER (PARTITION BY ${branchAccountant.branchId}
            ORDER BY ${branchAccountant.createdAt}, ${branchAccountant.email}) AS rank
        FROM ${branchAccountant}
      ) ranked
      WHERE rank <= ${INVOICE_ACCOUNTANTS_PER_BRANCH}::int
      ORDER BY branch_id, email`),
    db.select({ email: user.email }).from(user).where(eligible(user, 'developer')).limit(2),
  ])
  return {
    revision: allocated?.revision,
    branches,
    accountants: accountants.rows,
    // The database allows one Developer; anything else sends none.
    developerEmail: developers.length === 1 ? (developers[0]?.email ?? null) : null,
  }
}

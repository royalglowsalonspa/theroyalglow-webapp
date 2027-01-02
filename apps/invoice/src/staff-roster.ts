import { INVOICE_STAFF_ROSTER_MAX_BYTES, invoiceStaffRosterSchema } from '@rgss/types'
import { snapshotHash } from './contracts'
import type { InvoiceEnv } from './env'
import { signedBody } from './signed-body'

// Admin is the only place invoice portal access is managed. Each signed roster
// is the complete set of grants: the portal copies it, audits every grant it
// adds, changes or removes, and ignores rosters older than the last one.
const hasNewRevision = 'EXISTS (SELECT 1 FROM invoice_roster_state WHERE id = 1 AND revision < ?1)'
const incoming = `SELECT value ->> '$.email' AS email, value ->> '$.branchId' AS branch_id,
                  value ->> '$.role' AS role FROM json_each(?2)`
const sameGrant = 'i.email = g.email AND i.branch_id = g.branch_id'
const auditGrant = `INSERT INTO invoice_grant_change (id, actor, email, branch_id, old_role, new_role)
  SELECT lower(hex(randomblob(16))), 'system:staff-roster',`

export async function ingestStaffRoster(request: Request, env: InvoiceEnv): Promise<Response> {
  if (env.INVOICE_ROSTER_SECRET === env.BILLING_EVENT_SECRET) {
    return new Response(null, { status: 503 })
  }
  const body = await signedBody(request, env.INVOICE_ROSTER_SECRET, INVOICE_STAFF_ROSTER_MAX_BYTES)
  if (typeof body !== 'string') return body

  let payload: unknown
  try {
    payload = JSON.parse(body)
  } catch {
    return new Response(null, { status: 400 })
  }
  const parsed = invoiceStaffRosterSchema.safeParse(payload)
  if (!parsed.success || parsed.data.source !== env.BILLING_SOURCE) {
    return new Response(null, { status: 400 })
  }
  const { revision, branches, assignments, developer } = parsed.data
  if (revision > (Date.now() + 300_000) * 1_000) return new Response(null, { status: 400 })

  const hash = await snapshotHash(body)
  const grants = JSON.stringify(assignments)
  const db = env.DB
  const withGrants = (sql: string) => db.prepare(sql).bind(revision, grants)
  // D1 applies the gated batch as one transaction, so a concurrent roster in
  // another isolate sees either none or all of it. The watermark moves last.
  const results = await db.batch<{ revision: number; body_hash: string }>([
    db
      .prepare(`INSERT INTO invoice_access_branch (branch_id, name)
      SELECT value ->> '$.id', value ->> '$.name' FROM json_each(?2) WHERE ${hasNewRevision}
      ON CONFLICT (branch_id) DO UPDATE SET name = excluded.name
      WHERE invoice_access_branch.name IS NOT excluded.name`)
      .bind(revision, JSON.stringify(branches)),
    // Audit against the grants as they were, before any change below.
    withGrants(`${auditGrant} g.email, g.branch_id, g.role, NULL FROM invoice_grant g
      WHERE ${hasNewRevision} AND NOT EXISTS (SELECT 1 FROM (${incoming}) i WHERE ${sameGrant})`),
    withGrants(`${auditGrant} g.email, g.branch_id, g.role, i.role
      FROM invoice_grant g JOIN (${incoming}) i ON ${sameGrant}
      WHERE ${hasNewRevision} AND i.role <> g.role`),
    withGrants(`${auditGrant} i.email, i.branch_id, NULL, i.role FROM (${incoming}) i
      WHERE ${hasNewRevision} AND NOT EXISTS (SELECT 1 FROM invoice_grant g WHERE ${sameGrant})`),
    withGrants(`DELETE FROM invoice_grant WHERE ${hasNewRevision}
      AND (email, branch_id) NOT IN (SELECT email, branch_id FROM (${incoming}))`),
    withGrants(`UPDATE invoice_grant AS g SET role = i.role FROM (${incoming}) AS i
      WHERE ${hasNewRevision} AND ${sameGrant} AND i.role <> g.role`),
    withGrants(`INSERT INTO invoice_grant (email, branch_id, role)
      SELECT email, branch_id, role FROM (${incoming}) WHERE ${hasNewRevision}
      ON CONFLICT (email, branch_id) DO NOTHING`),
    // Owner and Manager grants take effect only with a matching assignment.
    withGrants(`DELETE FROM invoice_staff_assignment WHERE ${hasNewRevision}
      AND (email, branch_id, role) NOT IN (
        SELECT email, branch_id, role FROM (${incoming}) WHERE role IN ('owner', 'manager'))`),
    withGrants(`INSERT INTO invoice_staff_assignment (email, branch_id, role)
      SELECT email, branch_id, role FROM (${incoming})
      WHERE ${hasNewRevision} AND role IN ('owner', 'manager')
      ON CONFLICT DO NOTHING`),
    db
      .prepare(`UPDATE invoice_roster_state
      SET revision = ?1, body_hash = ?2, received_at = ?3, developer_email = ?4
      WHERE id = 1 AND revision < ?1`)
      .bind(revision, hash, new Date().toISOString(), developer),
    db.prepare('SELECT revision, body_hash FROM invoice_roster_state WHERE id = 1'),
  ])
  const update = results.at(-2)
  const receipt = results.at(-1)?.results[0]
  if (!update || !receipt) throw new Error('Invoice roster receipt is missing')
  if (update.meta.changes === 1) return new Response(null, { status: 201 })
  const conflict = receipt.revision === revision && receipt.body_hash !== hash
  return new Response(null, { status: conflict ? 409 : 204 })
}

import { formatDateIN } from '@rgss/business'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { html } from 'hono/html'
import { z } from 'zod'
import { accountEmail, developerEmail } from './auth'
import { invoiceId } from './contracts'
import type { PortalEnv } from './env'

// Who may use the portal is managed in the admin portal and arrives in the
// signed staff roster (staff-roster.ts). This page only shows it. The one
// setting kept here is whether an accountant may see a branch's settlement
// amounts, which its Owner or the Developer decides.

type Role = 'owner' | 'manager' | 'accountant'
const settlementFormInput = z
  .object({
    branch: invoiceId,
    email: accountEmail,
    enabled: z.enum(['0', '1']),
  })
  .strict()
const accessFormLimit = bodyLimit({ maxSize: 2048, onError: (c) => c.text('Form too large.', 413) })
// ?1 = 1 lets the bootstrap Developer see every registered branch before the
// first roster names them. Everyone else sees only the branches they own.
const managedBranches = `SELECT b.branch_id FROM invoice_access_branch b WHERE ?1 = 1 OR EXISTS (
  SELECT 1 FROM invoice_effective_grant g WHERE g.email = ?2
  AND g.branch_id = b.branch_id AND g.role = 'owner')`

interface Grant {
  email: string
  role: Role
  is_developer: number
  listed: number
  settlement_enabled: number
}
interface Change {
  actor: string
  email: string
  old_role: Role | null
  new_role: Role | null
  settlement_enabled: number | null
  changed_at: string
}

const roleLabels: Record<Role, string> = {
  owner: 'Owner',
  manager: 'Manager',
  accountant: 'Chartered accountant (read-only)',
}

function settlementGrantForm(branch: string, grant: Grant) {
  const action = grant.settlement_enabled ? 'Remove settlement access' : 'Allow settlement access'
  return html`<form method="post" action="/portal/access/settlements">
    <input type="hidden" name="branch" value="${branch}">
    <input type="hidden" name="email" value="${grant.email}">
    <input type="hidden" name="enabled" value="${grant.settlement_enabled ? '0' : '1'}">
    <button type="submit" aria-label="${action} for ${grant.email}">${action}</button></form>`
}

export const grantRoutes = new Hono<PortalEnv>()

grantRoutes.get('/', async (c) => {
  const actor = c.get('email')
  const bootstrap = c.get('isDeveloper') || c.get('bootstrap')
  const scope = [Number(bootstrap), actor]
  const branches = (
    await c.env.DB.prepare(`SELECT b.branch_id, b.name FROM invoice_access_branch b
      WHERE b.branch_id IN (${managedBranches}) ORDER BY coalesce(b.name, b.branch_id), b.branch_id`)
      .bind(...scope)
      .all<{ branch_id: string; name: string | null }>()
  ).results
  if (!bootstrap && !branches.length) return c.text('Branch owner permission required.', 403)
  const branch = c.req.query('branch') ?? branches[0]?.branch_id
  if (branch !== undefined && !branches.some((b) => b.branch_id === branch)) return c.notFound()

  const [grants, changes, check, roster] = await Promise.all([
    c.env.DB.prepare(`SELECT e.email, e.role,
      e.email IS (SELECT developer_email FROM invoice_roster_state WHERE id = 1) AS is_developer,
      EXISTS (SELECT 1 FROM json_each(s.members_json) WHERE value = e.email) AS listed,
      EXISTS (SELECT 1 FROM invoice_accountant_settlement_grant a
        WHERE a.email = e.email AND a.branch_id = e.branch_id) AS settlement_enabled
      FROM invoice_effective_grant e CROSS JOIN invoice_access_sync s
      WHERE e.branch_id = ?3 AND e.branch_id IN (${managedBranches})
      ORDER BY is_developer DESC, CASE e.role WHEN 'owner' THEN 0 WHEN 'manager' THEN 1 ELSE 2 END,
        e.email`)
      .bind(...scope, branch ?? null)
      .all<Grant>(),
    c.env.DB.prepare(`WITH branch_history AS (
      SELECT actor, email, old_role, new_role, changed_at, NULL AS settlement_enabled, rowid AS seq
      FROM invoice_grant_change WHERE branch_id = ?3
      UNION ALL
      SELECT actor, email, NULL, NULL, changed_at, enabled, rowid
      FROM invoice_settlement_grant_change WHERE branch_id = ?3
    )
    SELECT actor, email, old_role, new_role, changed_at, settlement_enabled FROM branch_history
    WHERE ?3 IN (${managedBranches}) ORDER BY changed_at DESC, seq DESC LIMIT 50`)
      .bind(...scope, branch ?? null)
      .all<Change>(),
    c.env.DB.prepare('SELECT checked_at, status FROM invoice_access_sync WHERE id = 1').first<{
      checked_at: string | null
      status: string
    }>(),
    c.env.DB.prepare(
      'SELECT received_at, developer_email FROM invoice_roster_state WHERE id = 1',
    ).first<{ received_at: string | null; developer_email: string | null }>(),
  ])
  const syncText =
    c.env.ACCESS_POLICY_SYNC_ENABLED !== 'true'
      ? 'Automatic Google allowlist sync is off.'
      : check?.status === 'failed'
        ? 'The last Google allowlist sync failed. A retry is scheduled.'
        : check?.checked_at
          ? `Google allowlist last checked at ${check.checked_at}.`
          : 'Awaiting the first Google allowlist sync.'
  const rosterText = roster?.received_at
    ? `Last update from the admin portal: ${roster.received_at}.`
    : 'No access list has arrived from the admin portal yet.'
  const bootstrapAddress = developerEmail(c.env)
  const developerMismatch =
    c.get('isDeveloper') &&
    bootstrapAddress !== null &&
    roster?.developer_email !== undefined &&
    roster.developer_email !== null &&
    roster.developer_email !== bootstrapAddress
  const nameOf = (id: string) => branches.find((b) => b.branch_id === id)?.name ?? id
  return c.html(html`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <link rel="stylesheet" href="/portal/styles.css"><title>Branch access · Royal Glow</title></head><body><main>
    <nav aria-label="Invoice portal"><a href="/portal/home">Dashboard</a><a href="/portal/search">Invoice search</a></nav>
    <h1>Branch access</h1>
    <p>Access is managed in the admin portal. Users &amp; Roles sets each branch’s Owner, Manager and
      chartered accountants, and the Developer can see every branch. Changes arrive here automatically.</p>
    <p>${rosterText} ${syncText}</p>
    ${
      developerMismatch
        ? html`<p role="status">The admin portal’s Developer is ${roster?.developer_email}, but this
          portal’s sign-in bootstrap address is ${bootstrapAddress}. Update ACCESS_DEVELOPER_EMAIL.</p>`
        : ''
    }
    ${
      branch
        ? html`<form method="get"><label>Branch <select name="branch">
      ${branches.map((b) => html`<option value="${b.branch_id}" ${b.branch_id === branch ? 'selected' : ''}>${b.name ?? b.branch_id}</option>`)}
      </select></label><button>View branch</button></form>
      <h2>People with access to ${nameOf(branch)}</h2>
      ${
        grants.results.some((g) => g.role === 'accountant')
          ? html`<p>Settlement access lets an accountant view this branch’s amounts due and receivable.</p>`
          : ''
      }
      ${
        grants.results.length
          ? html`<ul>${grants.results.map(
              (g) =>
                html`<li>${g.email} · ${g.is_developer ? 'Developer (every branch)' : roleLabels[g.role]} ·
        ${g.listed ? 'Listed at last Google allowlist check' : 'Awaiting Google allowlist confirmation'}
        ${g.role === 'accountant' ? settlementGrantForm(branch, g) : ''}</li>`,
            )}</ul>`
          : 'Nobody has access to this branch yet.'
      }
      <h2>Recent changes</h2>
      ${
        changes.results.length
          ? html`<ul>${changes.results.map(
              (change) =>
                html`<li><time datetime="${change.changed_at}">${formatDateIN(new Date(change.changed_at))}</time> · ${change.actor === 'system:staff-roster' ? 'admin portal' : change.actor} ·
          ${change.email} · ${
            change.settlement_enabled === null
              ? `${change.old_role ? roleLabels[change.old_role] : 'no access'} → ${change.new_role ? roleLabels[change.new_role] : 'removed'}`
              : change.settlement_enabled
                ? 'Settlement access allowed'
                : 'Settlement access removed'
          }</li>`,
            )}</ul>`
          : 'No recorded changes.'
      }`
        : html`<p>No branches have arrived from the admin portal yet.</p>`
    }
    </main></body></html>`)
})

grantRoutes.post('/settlements', accessFormLimit, async (c) => {
  if (c.req.header('origin') !== new URL(c.req.url).origin)
    return c.text('Same-origin form required.', 403)
  if (c.req.header('content-type')?.split(';')[0] !== 'application/x-www-form-urlencoded')
    return c.text('Expected an access form.', 415)
  const parsed = settlementFormInput.safeParse(await c.req.parseBody({ all: true }))
  if (!parsed.success) return c.text('Check the branch, email address and settlement access.', 400)
  const { branch, email, enabled } = parsed.data
  const actor = c.get('email')
  const { DB: db } = c.env
  const ownsBranch = `SELECT 1 FROM invoice_effective_grant
    WHERE email = ?1 AND branch_id = ?2 AND role = 'owner'`
  if (!(await db.prepare(ownsBranch).bind(actor, branch).first()))
    return c.text('Branch owner permission required.', 403)
  const id = crypto.randomUUID()
  const audit = db
    .prepare(`INSERT INTO invoice_settlement_grant_change (id, actor, email, branch_id, enabled)
    SELECT ?3, ?1, g.email, g.branch_id, ?5 FROM invoice_effective_grant g
    WHERE g.email = ?4 AND g.branch_id = ?2 AND g.role = 'accountant'
      AND EXISTS (${ownsBranch})
      AND EXISTS (SELECT 1 FROM invoice_accountant_settlement_grant a
        WHERE a.email = g.email AND a.branch_id = g.branch_id) <> ?5`)
    .bind(actor, branch, id, email, Number(enabled))
  const mutation =
    enabled === '1'
      ? db.prepare(`INSERT INTO invoice_accountant_settlement_grant (email, branch_id)
      SELECT email, branch_id FROM invoice_settlement_grant_change WHERE id = ?`)
      : db.prepare(`DELETE FROM invoice_accountant_settlement_grant WHERE (email, branch_id) IN
      (SELECT email, branch_id FROM invoice_settlement_grant_change WHERE id = ?)`)
  const [written] = await db.batch([audit, mutation.bind(id)])
  if (written?.meta.changes !== 1)
    return c.text('No change saved. Check the current accountant and settlement grants.', 409)
  return c.redirect(`/portal/access?branch=${encodeURIComponent(branch)}`, 303)
})

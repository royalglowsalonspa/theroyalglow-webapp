import { formatDateIN, formatINR, IST_TIME_ZONE, istToday } from '@rgss/business'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { html } from 'hono/html'
import { z } from 'zod'
import { invoiceId } from './contracts'
import type { PortalEnv } from './env'
import { monthlyCloseBranchRole } from './monthly-close-store'
import {
  parseStatementCsv,
  STATEMENT_CSV_HEADER,
  STATEMENT_MAX_BYTES,
  STATEMENT_MAX_ROWS,
  type StatementEntry,
} from './statement-csv'
import {
  type MatchKind,
  type MatchTarget,
  matchStatementLine,
  readStatementHistory,
  readStatementImport,
  type StatementLine,
  saveStatementImport,
  statementDigest,
  unmatchStatementLine,
} from './statement-store'

const importPath = '/portal/statements'
const timestamp = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: IST_TIME_ZONE,
})
const filters = z.object({
  branch: invoiceId.optional(),
  id: z.uuidv4().optional(),
  before: z.uuidv4().optional(),
})
const upload = z.strictObject({
  branch: invoiceId,
  account: z
    .string()
    .trim()
    .regex(/^[A-Za-z][A-Za-z0-9_-]{0,39}$/)
    .toUpperCase(),
  statement: z.string().min(1).max(STATEMENT_MAX_BYTES),
})
const confirm = upload.extend({ digest: z.hash('sha256', { enc: 'hex' }) })

function statementUrl(branch: string, extra: Record<string, string> = {}) {
  return `${importPath}?${new URLSearchParams({ branch, ...extra })}`
}

function page(body: ReturnType<typeof html>, branch?: string) {
  const scope = branch ? `?${new URLSearchParams({ branch })}` : ''
  return html`<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <link rel="stylesheet" href="/portal/styles.css"><title>Bank and provider statements · Royal Glow</title>
    </head><body><main class="dashboard"><nav aria-label="Invoice portal">
      <a href="/portal/home${scope}">Invoice dashboard</a>
      <a href="/portal/cash-close${scope}">Daily cash close</a>
    </nav><h1>Bank and provider statements</h1>${body}</main></body></html>`
}

const kindLabels: Record<MatchKind, string> = {
  cash_deposit: 'Cash deposit',
  supplier_payment: 'Supplier payment',
  refund_payout: 'Refund payout',
}

const shortDate = (day: string) => formatDateIN(new Date(`${day}T00:00:00Z`))

function targetText(target: MatchTarget, branch: string) {
  return html`${kindLabels[target.kind]} · ${target.label} · <time datetime="${target.datedOn}">${shortDate(target.datedOn)}</time>${
    target.cashDay
      ? html` · <a href="/portal/cash-close?${new URLSearchParams({ branch, day: target.cashDay })}">cash close</a>`
      : ''
  }`
}

/** A saved line's match, or its candidates with match forms (Owner and Manager only). */
function matchCell(line: StatementLine, branch: string, importId: string, canEdit: boolean) {
  const hidden = html`<input type="hidden" name="branch" value="${branch}">
    <input type="hidden" name="import" value="${importId}">`
  if (line.match) {
    return html`<p><strong>Matched</strong>: ${targetText(line.match, branch)}</p>
      <p class="dashboard-note">By <span class="email-address">${line.match.matchedBy}</span> · ${timestamp.format(line.match.matchedAt)} IST</p>
      ${
        canEdit
          ? html`<form action="${importPath}/unmatch" method="post" class="close-review-form">${hidden}
            <input type="hidden" name="match" value="${line.match.matchId}">
            <label>Reason to unmatch <input name="reason" maxlength="500" required></label>
            <button type="submit">Unmatch</button></form>`
          : ''
      }`
  }
  if (!line.candidates.length) return html`<p>Unmatched · no record of this branch fits</p>`
  return html`<p>Unmatched</p><ul>${line.candidates.map(
    (candidate) =>
      html`<li>${candidate.exact ? html`<strong>Suggested</strong>: ` : ''}${targetText(candidate, branch)}${
        canEdit
          ? html`<form action="${importPath}/match" method="post">${hidden}
          <input type="hidden" name="id" value="${crypto.randomUUID()}">
          <input type="hidden" name="account" value="${line.account}">
          <input type="hidden" name="reference" value="${line.reference}">
          <input type="hidden" name="kind" value="${candidate.kind}">
          <input type="hidden" name="target" value="${candidate.id}">
          <button type="submit">Match</button></form>`
          : ''
      }</li>`,
  )}</ul>`
}

function statementRows(
  rows: readonly (StatementEntry | StatementLine)[],
  branch: string,
  saved?: { importId: string; canEdit: boolean },
) {
  return html`<div class="gst-review-table"><table><thead><tr>
    <th scope="col">Posted on</th><th scope="col">Reference</th><th scope="col">Direction</th>
    ${saved ? html`<th scope="col">Match</th>` : ''}<th scope="col">Amount</th>
    </tr></thead><tbody>${rows.map(
      (row) => html`<tr>
        <td><time datetime="${row.postedOn}">${shortDate(row.postedOn)}</time></td>
        <td>${row.reference}</td><td>${row.direction === 'credit' ? 'Credit' : 'Debit'}</td>
        ${saved && 'candidates' in row ? html`<td>${matchCell(row, branch, saved.importId, saved.canEdit)}</td>` : ''}
        <td>${formatINR(row.amountPaise)}</td>
      </tr>`,
    )}</tbody></table></div>`
}

const matchForm = z.strictObject({
  branch: invoiceId,
  import: z.uuidv4(),
  id: z.uuidv4(),
  account: z.string().regex(/^[A-Z][A-Z0-9_-]{0,39}$/),
  reference: z.string().min(4).max(80),
  kind: z.enum(['cash_deposit', 'supplier_payment', 'refund_payout']),
  target: z.string().min(1).max(64),
})
const unmatchForm = z.strictObject({
  branch: invoiceId,
  import: z.uuidv4(),
  match: z.uuidv4(),
  reason: z.string().trim().min(1).max(500),
})

function sameOriginForm(c: Context<PortalEnv>) {
  if (c.req.header('origin') !== new URL(c.req.url).origin)
    return c.text('Same-origin form required.', 403)
  if (c.req.header('content-type')?.split(';')[0] !== 'application/x-www-form-urlencoded')
    return c.text('Expected a statement match form.', 415)
  return null
}

export const statementRoutes = new Hono<PortalEnv>()

statementRoutes.get('/', async (c) => {
  const selection = filters.safeParse({
    branch: c.req.query('branch') || undefined,
    id: c.req.query('import'),
    before: c.req.query('before'),
  })
  if (!selection.success) return c.text('Choose a valid branch and statement.', 400)
  const { branch, id, before } = selection.data
  const email = c.get('email')
  const { results: grants } = await c.env.DB.prepare(`
    SELECT branch_id AS branch, role FROM invoice_effective_grant
    WHERE email = ? AND role IN ('owner', 'manager', 'accountant') ORDER BY branch_id
  `)
    .bind(email)
    .all<{ branch: string; role: 'owner' | 'manager' | 'accountant' }>()
  const grant = grants.find((row) => row.branch === branch)
  if (branch && !grant) return c.notFound()
  const history = branch ? await readStatementHistory(c.env, email, branch, before) : null
  const result = branch && id ? await readStatementImport(c.env, email, branch, id) : null
  if (id && !result) return c.notFound()

  return c.html(
    page(
      html`
    <form action="${importPath}" method="get" class="dashboard-filters">
      <label>Branch<select name="branch" required><option value="">Select a branch</option>
        ${grants.map((row) => html`<option value="${row.branch}" ${row.branch === branch ? 'selected' : ''}>${row.branch}</option>`)}
      </select></label><button type="submit">View statements</button>
    </form>
    ${
      grant && grant.role !== 'accountant'
        ? html`<h2>Import transactions</h2>
          <form action="${importPath}/preview" method="post" enctype="multipart/form-data" class="close-review-form">
            <input type="hidden" name="branch" value="${branch}">
            <label>Account or provider label
              <input name="account" required maxlength="40" aria-describedby="account-help">
            </label><p id="account-help" class="dashboard-note">Use a consistent label without an account number. Use letters, digits, hyphens, or underscores and start with a letter.</p>
            <label>Transactions CSV
              <input name="statement" type="file" accept=".csv,text/csv" required aria-describedby="statement-format">
            </label><p id="statement-format" class="dashboard-note">Choose a UTF-8 CSV with up to ${STATEMENT_MAX_ROWS} INR transactions for this branch, up to 32 KiB. Use this header.<br>
              <code class="email-address">${STATEMENT_CSV_HEADER}</code><br>
              Use YYYY-MM-DD statement dates, unique references of 4 to 80 characters, <code>credit</code> or <code>debit</code>, and positive whole paise.</p>
            <button type="submit">Preview import</button>
          </form>`
        : ''
    }
    ${
      branch && result
        ? html`<h2>Imported transactions for ${result.receipt.account}</h2>
          <p class="dashboard-note">${result.receipt.rowCount} transactions · Imported by <span class="email-address">${result.receipt.importedBy}</span> · <time datetime="${new Date(result.receipt.importedAt).toISOString()}">${timestamp.format(result.receipt.importedAt)} IST</time></p>
          <p class="dashboard-note">Match each line to the deposit, supplier payment or bank refund it records: same branch, direction and amount, dated on or before the line. A matched record can't be voided until the line is unmatched.</p>
          ${statementRows(result.entries, branch, {
            importId: result.receipt.id,
            canEdit: grant?.role === 'owner' || grant?.role === 'manager',
          })}`
        : ''
    }
    ${
      branch && history
        ? html`<h2>Statement history</h2>
          ${history.imports.length ? html`<ul>${history.imports.map((receipt) => html`<li><a href="${statementUrl(branch, { import: receipt.id })}">${receipt.account} · ${receipt.rowCount} transactions · ${timestamp.format(receipt.importedAt)} IST</a></li>`)}</ul>` : html`<p>No statements on this page.</p>`}
          ${history.next ? html`<p><a href="${statementUrl(branch, { before: history.next })}">Older statements</a></p>` : ''}
          ${before ? html`<p><a href="${statementUrl(branch)}">Latest statements</a></p>` : ''}`
        : ''
    }
  `,
      branch,
    ),
  )
})

statementRoutes.use(
  '*',
  bodyLimit({
    maxSize: 128 * 1024,
    onError: (c) => c.text('Statement form is too large.', 413),
  }),
)

statementRoutes.post('/preview', (c) => handleUpload(c, false))
statementRoutes.post('/import', (c) => handleUpload(c, true))

statementRoutes.post(
  '/match',
  bodyLimit({ maxSize: 2048, onError: (c) => c.text('Statement match form is too large.', 413) }),
  async (c) => {
    const refused = sameOriginForm(c)
    if (refused) return refused
    const form = matchForm.safeParse(await c.req.parseBody())
    if (!form.success) return c.text('Choose a statement line and a record to match.', 400)
    const { branch, import: importId, id, account, reference, kind, target } = form.data
    const email = c.get('email')
    if (!(await monthlyCloseBranchRole(c.env, email, branch))) return c.notFound()
    const result = await matchStatementLine(c.env, {
      id,
      email,
      branch,
      account,
      reference,
      kind,
      targetId: target,
    })
    if (result === 'forbidden') return c.text('Only a branch Owner or Manager can match.', 403)
    if (result === 'taken') {
      return c.text('The line or the record is already matched. Open the statement again.', 409)
    }
    return c.redirect(statementUrl(branch, { import: importId }), 303)
  },
)

statementRoutes.post(
  '/unmatch',
  bodyLimit({ maxSize: 2048, onError: (c) => c.text('Statement match form is too large.', 413) }),
  async (c) => {
    const refused = sameOriginForm(c)
    if (refused) return refused
    const form = unmatchForm.safeParse(await c.req.parseBody())
    if (!form.success) return c.text('Enter a reason of up to 500 characters to unmatch.', 400)
    const { branch, import: importId, match, reason } = form.data
    const email = c.get('email')
    if (!(await monthlyCloseBranchRole(c.env, email, branch))) return c.notFound()
    const result = await unmatchStatementLine(c.env, { email, branch, matchId: match, reason })
    if (result === 'forbidden') return c.text('Only a branch Owner or Manager can unmatch.', 403)
    if (result === 'missing') return c.text('This match has already ended.', 409)
    return c.redirect(statementUrl(branch, { import: importId }), 303)
  },
)

async function handleUpload(c: Context<PortalEnv>, shouldSave: boolean) {
  if (c.req.header('origin') !== new URL(c.req.url).origin)
    return c.text('Same-origin form required.', 403)
  const contentType = c.req.header('content-type')?.split(';')[0]
  const fileUpload = !shouldSave && contentType === 'multipart/form-data'
  if (!fileUpload && contentType !== 'application/x-www-form-urlencoded')
    return c.text('Expected a statement form.', 415)

  let payload: Awaited<ReturnType<typeof c.req.parseBody>>
  try {
    payload = await c.req.parseBody({ all: true })
    if (fileUpload) {
      const file = payload.statement
      if (!(file instanceof File)) return c.text('Choose a CSV file.', 400)
      if (file.size > STATEMENT_MAX_BYTES) return c.text('Choose a CSV within 32 KiB.', 413)
      payload.statement = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(
        await file.arrayBuffer(),
      )
    }
  } catch {
    return c.text('Choose a valid UTF-8 CSV file.', 400)
  }
  const form = shouldSave ? confirm.safeParse(payload) : upload.safeParse(payload)
  if (!form.success) return c.text('Check the statement, branch, and account label.', 400)
  const { branch, account, statement } = form.data
  const email = c.get('email')
  const role = await monthlyCloseBranchRole(c.env, email, branch)
  if (!role) return c.notFound()
  if (role === 'accountant') return c.text('Statement imports are read-only for accountants.', 403)

  const parsed = parseStatementCsv(statement, branch, istToday())
  if ('error' in parsed) {
    const error =
      'line' in parsed
        ? `Line ${parsed.line} ${parsed.error === 'duplicate-reference' ? 'repeats a reference.' : 'has an invalid field. Check the branch, date, reference, direction and amount.'}`
        : `Check the CSV header and include 1 to ${STATEMENT_MAX_ROWS} transactions within 32 KiB.`
    return c.html(
      page(
        html`<p role="alert">${error}</p><p><a href="${statementUrl(branch)}">Return to statements</a></p>`,
        branch,
      ),
      422,
    )
  }

  const digest = await statementDigest(branch, account, parsed.rows)
  if (!shouldSave) {
    return c.html(
      page(
        html`<h2>Preview ${parsed.rows.length} transactions for ${account}</h2>
      <p class="dashboard-note">Review the dates, directions and amounts before saving to ${branch}.</p>
      ${statementRows(parsed.rows, branch)}
      <form action="${importPath}/import" method="post">
        <input type="hidden" name="branch" value="${branch}">
        <input type="hidden" name="account" value="${account}">
        <input type="hidden" name="statement" value="${statement}">
        <input type="hidden" name="digest" value="${digest}">
        <button type="submit">Confirm import</button><a href="${statementUrl(branch)}">Cancel</a>
      </form>`,
        branch,
      ),
    )
  }
  if (!('digest' in form.data) || form.data.digest !== digest)
    return c.text('The statement changed. Preview it again.', 409)

  const result = await saveStatementImport(c.env, {
    email,
    branch,
    account,
    digest,
    entries: parsed.rows,
  })
  if ('id' in result) return c.redirect(statementUrl(branch, { import: result.id }), 303)
  if (result.error === 'forbidden')
    return c.text('You no longer have permission to import for this branch.', 403)
  return c.html(
    page(
      html`<p role="alert">A reference already exists for this branch and account. Submit a statement containing only new transactions.</p><p><a href="${statementUrl(branch)}">Return to statements</a></p>`,
      branch,
    ),
    409,
  )
}

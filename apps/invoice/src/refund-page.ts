import { formatDateIN, formatINR, istToday } from '@rgss/business'
import {
  CREDIT_NOTE_REASON_LABELS,
  type CreditNoteReason,
  creditNoteReasonSchema,
} from '@rgss/types'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { html } from 'hono/html'
import { z } from 'zod'
import { type InvoiceRecord, invoiceId } from './contracts'
import {
  type ApprovedRefund,
  creditNoteCommandBody,
  creditNoteTarget,
  queueCreditNoteStatements,
  requeueCreditNoteStatement,
  sendCreditNoteCommand,
} from './credit-notes'
import { dispatchInvoice } from './delivery'
import { discussLink } from './discussion-page'
import type { PortalEnv } from './env'
import { loadSnapshot } from './snapshot'
import { type RefundState, refundReleasedStates } from './state-machines'

const method = z.enum(['cash', 'upi', 'card', 'online'])
const requestId = z.uuidv4().transform((id) => id.toLowerCase())
const note = z.string().trim().min(1).max(500)
const requestForm = z.strictObject({
  requestId,
  method,
  amount: z
    .string()
    .regex(/^\d{1,8}(?:\.\d{1,2})?$/)
    .transform((value) => {
      const [whole, fraction = ''] = value.split('.')
      return Number(whole) * 100 + Number(fraction.padEnd(2, '0'))
    })
    .pipe(z.int().positive()),
  lines: z
    .array(
      z
        .string()
        .regex(/^[1-9]\d?$/)
        .transform(Number),
    )
    .min(1)
    .max(60)
    .refine((lines) => new Set(lines).size === lines.length)
    .transform((lines) => lines.sort((a, b) => a - b)),
  reason: note,
})
const decisionForm = z
  .strictObject({
    requestId,
    decision: z.enum(['approved', 'rejected']),
    note,
    creditReason: creditNoteReasonSchema.optional(),
  })
  .refine((form) => form.decision === 'rejected' || form.creditReason !== undefined, {
    message: 'Choose why the credit note is due.',
  })
const requestOnlyForm = z.strictObject({ requestId })
const payoutForm = z.strictObject({
  requestId,
  method: z.enum(['cash', 'upi', 'card', 'online', 'bank_transfer']),
  reference: z
    .string()
    .trim()
    .transform((value) => value.toUpperCase())
    .pipe(z.string().max(80)),
  paidOn: z.iso.date(),
})
const stateLabels: Record<RefundState, string> = {
  requested: 'Pending owner review',
  approved: 'Approved; credit note not asked for yet',
  rejected: 'Rejected',
  withdrawn: 'Withdrawn',
  credit_note_pending: 'Approved; credit note being issued',
  credit_note_issued: 'Credit note issued; refund to be paid',
  credit_note_refused: 'Credit note refused',
  paid_out: 'Refunded',
}
type Role = 'owner' | 'manager' | 'accountant'
interface RefundRequest {
  id: string
  invoice_id: string
  snapshot_hash: string
  invoice_number: string
  branch_id: string
  method: z.infer<typeof method>
  amount_paise: number
  lines: string
  reason: string
  requested_by: string
  requested_at: string
  decision: 'approved' | 'rejected' | null
  decision_note: string | null
  decided_by: string | null
  decided_at: string | null
  state: RefundState
  credit_reason: CreditNoteReason | null
  credit_note_id: string | null
  credit_note_number: string | null
  credit_note_issued_at: string | null
  refused_message: string | null
  withdrawn_by: string | null
  paid_out_method: string | null
  paid_out_reference: string | null
  paid_out_on: string | null
  paid_out_by: string | null
  command_state: string | null
  command_failure: string | null
}

const scopedRequests = `SELECT r.*, i.invoice_number, i.branch_id,
    cn.credit_note_number, cn.issued_at AS credit_note_issued_at,
    cmd.state AS command_state, cmd.failure AS command_failure
  FROM invoice_refund_request r JOIN issued_invoice i ON i.id = r.invoice_id
  JOIN invoice_effective_grant g ON g.branch_id = i.branch_id AND g.email = ?1
  LEFT JOIN issued_credit_note cn ON cn.id = r.credit_note_id
  LEFT JOIN invoice_credit_note_command cmd ON cmd.request_id = r.id`

async function scopedInvoice(c: Context<PortalEnv>, id: string) {
  return c.env.DB.prepare(`SELECT i.*, g.role FROM issued_invoice i
    JOIN invoice_effective_grant g ON g.branch_id = i.branch_id AND g.email = ?1
    WHERE i.id = ?2`)
    .bind(c.get('email'), id)
    .first<InvoiceRecord & { role: Role }>()
}

async function loadRefundFacts(c: Context<PortalEnv>, invoice: InvoiceRecord) {
  const { invoice: saved } = await loadSnapshot(c.env.FILES, invoice)
  return {
    eligible: saved.invoiceType === 'service' && saved.paymentStatus === 'paid',
    tenders: saved.paymentTenders ?? [
      { method: saved.paymentMethod, amountPaise: invoice.total_paise },
    ],
    items: saved.items,
  }
}

const page = (
  title: string,
  content: ReturnType<typeof html>,
) => html`<!doctype html><html lang="en">
  <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="stylesheet" href="/portal/styles.css"><title>${title} · Royal Glow</title></head>
  <body><main class="dashboard"><nav aria-label="Invoice portal"><a href="/portal/home">Dashboard</a>
  <a href="/portal/search">Find an invoice</a><a href="/portal/refunds">Refund requests</a></nav>
  <h1>${title}</h1>${content}</main></body></html>`

/** Requests that no longer hold part of the refundable amount, as an SQL list. */
const released = refundReleasedStates.map((state) => `'${state}'`).join(', ')

const reasonOptions = html`${creditNoteReasonSchema.options.map(
  (reason) => html`<option value="${reason}">${CREDIT_NOTE_REASON_LABELS[reason]}</option>`,
)}`

/** One request: its state, what was recorded, and the actions open to this person. */
function requestItem(
  r: RefundRequest,
  view: { role: Role; path: string; email: string; connected: boolean },
) {
  const staff = view.role !== 'accountant'
  const owner = view.role === 'owner'
  const idField = html`<input type="hidden" name="requestId" value="${r.id}">`
  const decide =
    r.state === 'requested' && owner
      ? html`
        <form method="post" action="${view.path}/decision" class="close-review-form">${idField}
          <label>Review note <textarea name="note" maxlength="500" required></textarea></label>
          <label>Credit note reason (for approval) <select name="creditReason">${reasonOptions}</select></label>
          <div><button name="decision" value="approved">Approve and issue credit note</button>
          <button name="decision" value="rejected">Reject request</button></div>
        </form>`
      : ''
  const withdraw =
    r.state === 'requested' && (owner || (staff && r.requested_by === view.email))
      ? html`<form method="post" action="${view.path}/withdraw">${idField}<button>Withdraw request</button></form>`
      : ''
  const askAgain =
    owner && view.connected && (r.state === 'approved' || r.command_state === 'failed')
      ? html`<form method="post" action="${view.path}/credit-note">${idField}
          ${r.state === 'approved' ? html`<label>Credit note reason <select name="creditReason">${reasonOptions}</select></label>` : ''}
          <button>${r.state === 'approved' ? 'Ask Admin for the credit note' : 'Ask Admin again'}</button></form>`
      : ''
  const payout =
    r.state === 'credit_note_issued' && staff
      ? html`
        <form method="post" action="${view.path}/payout" class="close-review-form">${idField}
          <label>Paid back by <select name="method" required>
            <option value="cash">Cash</option><option value="upi">UPI</option><option value="card">Card</option>
            <option value="online">Online</option><option value="bank_transfer">Bank transfer</option>
          </select></label>
          <label>Reference (UTR, card slip; not needed for cash) <input name="reference" maxlength="80"></label>
          <label>Paid on <input name="paidOn" type="date" required value="${istToday(new Date())}"></label>
          <p class="dashboard-note">A cash refund counts in that day's cash close. If the day's count is already approved, count the day again with this refund first.</p>
          <button>Record refund paid</button>
        </form>`
      : ''
  return html`
      <strong>${formatINR(r.amount_paise)} · ${r.method} · ${stateLabels[r.state]}</strong>
      · <a href="${discussLink('refund_request', r.id, r.branch_id)}">Discuss</a>
      <p class="close-review-note">Lines ${r.lines.slice(1, -1).replaceAll(',', ', ')} · ${r.reason}</p>
      <p class="dashboard-note">${r.requested_by} submitted at ${r.requested_at}</p>
      ${r.decision_note ? html`<p class="close-review-note">${r.decision_note}</p><p class="dashboard-note">${r.decided_by} reviewed at ${r.decided_at}${r.credit_reason ? ` · ${CREDIT_NOTE_REASON_LABELS[r.credit_reason]}` : ''}</p>` : ''}
      ${r.withdrawn_by ? html`<p class="dashboard-note">Withdrawn by ${r.withdrawn_by}</p>` : ''}
      ${
        r.credit_note_id && r.credit_note_number
          ? html`<p>Credit note <a href="/portal/credit-notes/${r.credit_note_id}/pdf">${r.credit_note_number}</a>${r.credit_note_issued_at ? ` · ${formatDateIN(new Date(r.credit_note_issued_at))}` : ''}</p>`
          : ''
      }
      ${r.state === 'credit_note_refused' ? html`<p role="status">Admin refused the credit note: ${r.refused_message}</p>` : ''}
      ${r.command_state === 'failed' ? html`<p role="status">Admin could not be asked for the credit note (${r.command_failure}).</p>` : ''}
      ${r.state === 'approved' && !view.connected ? html`<p role="status">Credit notes are not connected in this environment.</p>` : ''}
      ${r.paid_out_by ? html`<p class="dashboard-note">Paid back ${r.paid_out_on} by ${r.paid_out_method}${r.paid_out_reference ? ` (${r.paid_out_reference})` : ''}, recorded by ${r.paid_out_by}</p>` : ''}
      ${decide}${withdraw}${askAgain}${payout}`
}

/** Approved request facts the credit-note request is built from. */
const approvedRefund = `SELECT r.id, r.invoice_id, i.branch_id, i.invoice_number, r.amount_paise,
    r.lines, r.reason, r.requested_by, r.credit_reason, r.decided_by, r.decided_at
  FROM invoice_refund_request r JOIN issued_invoice i ON i.id = r.invoice_id
  WHERE r.id = ?1 AND r.invoice_id = ?2 AND r.state = 'approved'`

/** Queue (and start) the credit-note request of an approved refund. */
async function askForCreditNote(c: Context<PortalEnv>, requestId: string, invoiceId: string) {
  if (!creditNoteTarget(c.env)) return
  const refund = await c.env.DB.prepare(approvedRefund)
    .bind(requestId, invoiceId)
    .first<ApprovedRefund>()
  if (!refund?.credit_reason) return
  await c.env.DB.batch(
    queueCreditNoteStatements(c.env, refund.id, creditNoteCommandBody(c.env, refund), Date.now()),
  )
  c.executionCtx.waitUntil(sendNow(c, refund.id, refund.invoice_id))
}

/** Ask Admin now and email an issued credit note now; the sweeps retry either. */
function sendNow(c: Context<PortalEnv>, requestId: string, invoiceId: string) {
  return sendCreditNoteCommand(c.env, requestId)
    .then(() =>
      c.env.INVOICE_DISPATCH_ON_INGEST === 'false' ? undefined : dispatchInvoice(c.env, invoiceId),
    )
    .catch(() => undefined)
}

export const refundRoutes = new Hono<PortalEnv>()

refundRoutes.use('*', async (c, next) => {
  if (c.req.method === 'POST') {
    if (c.req.header('origin') !== new URL(c.req.url).origin)
      return c.text('Same-origin form required.', 403)
    if (c.req.header('content-type')?.split(';')[0] !== 'application/x-www-form-urlencoded')
      return c.text('Expected a refund form.', 415)
  }
  await next()
})

refundRoutes.get('/', async (c) => {
  const selection = invoiceId.optional().safeParse(c.req.query('branch'))
  if (!selection.success) return c.text('Choose a valid branch.', 400)
  const branch = selection.data
  if (
    branch &&
    !(await c.env.DB.prepare(
      'SELECT 1 FROM invoice_effective_grant WHERE email = ?1 AND branch_id = ?2',
    )
      .bind(c.get('email'), branch)
      .first())
  )
    return c.notFound()
  const { results } = await c.env.DB.prepare(`${scopedRequests}
    WHERE (?2 IS NULL OR i.branch_id = ?2)
    ORDER BY r.state IN ('rejected', 'withdrawn', 'credit_note_refused', 'paid_out'),
      r.requested_at DESC, r.id LIMIT 100`)
    .bind(c.get('email'), branch ?? null)
    .all<RefundRequest>()
  return c.html(
    page(
      'Refund requests',
      html`
    <p class="dashboard-note">${branch ? `Showing ${branch}.` : 'Showing assigned branches.'} The list shows up to 100 requests, with open requests first. Find an invoice to review its requests.</p>
    ${
      results.length
        ? html`<ul>${results.map(
            (r) => html`<li>
      <a href="/portal/refunds/${r.invoice_id}">${r.invoice_number}</a>
      · ${r.branch_id} · ${formatINR(r.amount_paise)} · ${stateLabels[r.state]}${r.credit_note_number ? ` · ${r.credit_note_number}` : ''}
    </li>`,
          )}</ul>`
        : html`<p>No refund requests in this selection.</p>`
    }`,
    ),
  )
})

refundRoutes.get('/:invoiceId', async (c) => {
  const id = invoiceId.safeParse(c.req.param('invoiceId'))
  if (!id.success) return c.notFound()
  const invoice = await scopedInvoice(c, id.data)
  if (!invoice) return c.notFound()
  const [history, facts] = await Promise.all([
    c.env.DB.prepare(
      `${scopedRequests} WHERE r.invoice_id = ?2 ORDER BY r.requested_at DESC, r.id LIMIT 101`,
    )
      .bind(c.get('email'), invoice.id)
      .all<RefundRequest>(),
    invoice.role === 'accountant' ? null : loadRefundFacts(c, invoice).catch(() => null),
  ])
  const form = facts?.eligible && invoice.total_paise > 0
  const path = `/portal/refunds/${invoice.id}`
  return c.html(
    page(
      'Invoice refund review',
      html`
    <p>${invoice.invoice_number} · ${invoice.branch_id} · ${formatINR(invoice.total_paise)}</p>
    <p class="dashboard-note">A Manager or Owner asks; the branch Owner decides. Approval asks Admin for a credit note (CGST Act s.34), which reduces this invoice's GST in the month it is issued. Record how the money went back once the credit note is issued.</p>
    ${
      form
        ? html`
      <h2>Prepare a request</h2>
      <form method="post" class="close-review-form">
        <input type="hidden" name="requestId" value="${crypto.randomUUID()}">
        <label>Original tender <select name="method" required>
          ${facts.tenders.map((tender) => html`<option value="${tender.method}">${tender.method} · ${formatINR(tender.amountPaise)}</option>`)}
        </select></label>
        <label>Refund amount (₹) <input name="amount" maxlength="11" inputmode="decimal" required></label>
        <fieldset class="refund-lines"><legend>Affected lines</legend>${facts.items.map(
          (item, i) => html`
          <label><input name="lines" type="checkbox" value="${i + 1}"> ${i + 1}. ${item.name}</label>`,
        )}
        </fieldset>
        <label>Reason <textarea name="reason" maxlength="500" required></textarea></label>
        <button>Submit for review</button>
      </form>`
        : invoice.role !== 'accountant'
          ? html`<p>New requests require a verified paid service invoice with a positive balance at issuance.</p>`
          : ''
    }
    <h2>Request history</h2>
    ${
      history.results.length
        ? html`<ul>${history.results.slice(0, 100).map(
            (r) =>
              html`<li>${requestItem(r, {
                role: invoice.role,
                path,
                email: c.get('email'),
                connected: creditNoteTarget(c.env) !== null,
              })}</li>`,
          )}</ul>`
        : html`<p>No requests for this invoice.</p>`
    }
    ${history.results.length > 100 ? html`<p>Showing the latest 100 requests.</p>` : ''}`,
    ),
  )
})

const maxForm = bodyLimit({ maxSize: 8192 })

refundRoutes.post('/:invoiceId', maxForm, async (c) => {
  const id = invoiceId.safeParse(c.req.param('invoiceId'))
  if (!id.success) return c.notFound()
  const invoice = await scopedInvoice(c, id.data)
  if (!invoice) return c.notFound()
  if (invoice.role === 'accountant') return c.text('Staff permission required.', 403)
  const fields = await c.req.parseBody({ all: true }).catch(() => null)
  const input = requestForm.safeParse(fields && { ...fields, lines: [fields.lines ?? []].flat() })
  if (!input.success)
    return c.text('Enter a valid amount, original tender, affected lines and reason.', 400)
  const data = input.data
  const facts = await loadRefundFacts(c, invoice).catch(() => null)
  if (!facts) return c.text('The saved invoice could not be verified.', 503)
  const cap = facts.tenders.find((tender) => tender.method === data.method)?.amountPaise ?? 0
  if (
    !facts.eligible ||
    data.amount > cap ||
    data.lines.some((line) => line > facts.items.length)
  ) {
    return c.text('This request does not fit the saved paid invoice and tender.', 422)
  }
  const lines = JSON.stringify(data.lines)
  const actor = c.get('email')
  const path = `/portal/refunds/${invoice.id}`
  const result = await c.env.DB.prepare(`INSERT INTO invoice_refund_request
    (id, invoice_id, snapshot_hash, method, amount_paise, lines, reason, requested_by, requested_at)
    SELECT ?1, i.id, i.snapshot_hash, ?4, ?5, ?6, ?7, ?8, ?9
    FROM issued_invoice i JOIN invoice_effective_grant g ON g.branch_id = i.branch_id
    WHERE i.id = ?2 AND i.snapshot_hash = ?3 AND g.email = ?8 AND g.role IN ('owner', 'manager')
      AND ?5 <= ?10 - (SELECT COALESCE(SUM(amount_paise), 0) FROM invoice_refund_request
        WHERE invoice_id = i.id AND method = ?4 AND state NOT IN (${released}))
    ON CONFLICT(id) DO NOTHING`)
    .bind(
      data.requestId,
      invoice.id,
      invoice.snapshot_hash,
      data.method,
      data.amount,
      lines,
      data.reason,
      actor,
      new Date().toISOString(),
      cap,
    )
    .run()
  if (result.meta.changes === 1) return c.redirect(path, 303)
  const replay = await c.env.DB.prepare(`${scopedRequests} WHERE r.id = ?2 AND r.invoice_id = ?3
    AND g.role IN ('owner', 'manager')`)
    .bind(actor, data.requestId, invoice.id)
    .first<RefundRequest>()
  if (
    replay?.snapshot_hash === invoice.snapshot_hash &&
    replay.requested_by === actor &&
    replay.method === data.method &&
    replay.amount_paise === data.amount &&
    replay.lines === lines &&
    replay.reason === data.reason
  )
    return c.redirect(path, 303)
  return c.text(
    'The available request amount or invoice access changed. Reload and review existing requests.',
    409,
  )
})

refundRoutes.post('/:invoiceId/decision', maxForm, async (c) => {
  const id = invoiceId.safeParse(c.req.param('invoiceId'))
  if (!id.success) return c.notFound()
  const invoice = await scopedInvoice(c, id.data)
  if (!invoice) return c.notFound()
  if (invoice.role !== 'owner') return c.text('Branch owner permission required.', 403)
  const input = decisionForm.safeParse(await c.req.parseBody({ all: true }).catch(() => null))
  if (!input.success) return c.text('Choose a decision and enter a review note.', 400)
  const { requestId: request, decision, note: reason, creditReason } = input.data
  const owner = c.get('email')
  const path = `/portal/refunds/${invoice.id}`
  const result = await c.env.DB.prepare(`UPDATE invoice_refund_request
    SET state = ?3, decision = ?3, decision_note = ?4, decided_by = ?5, decided_at = ?6,
      credit_reason = ?7
    WHERE id = ?1 AND invoice_id = ?2 AND state = 'requested' AND EXISTS (
      SELECT 1 FROM issued_invoice i JOIN invoice_effective_grant g ON g.branch_id = i.branch_id
      WHERE i.id = ?2 AND i.snapshot_hash = invoice_refund_request.snapshot_hash
        AND g.email = ?5 AND g.role = 'owner')`)
    .bind(
      request,
      invoice.id,
      decision,
      reason,
      owner,
      new Date().toISOString(),
      decision === 'approved' ? (creditReason ?? null) : null,
    )
    .run()
  if (result.meta.changes === 1) {
    if (decision === 'approved') await askForCreditNote(c, request, invoice.id)
    return c.redirect(path, 303)
  }
  const current = await c.env.DB.prepare(
    `${scopedRequests} WHERE r.id = ?2 AND r.invoice_id = ?3 AND g.role = 'owner'`,
  )
    .bind(owner, request, invoice.id)
    .first<RefundRequest>()
  if (!current) return c.notFound()
  if (
    current.decision === decision &&
    current.decision_note === reason &&
    current.decided_by === owner
  ) {
    return c.redirect(path, 303)
  }
  return c.text('This request changed. Reload its review history.', 409)
})

// The requester, or the branch Owner, withdraws a request before its decision.
refundRoutes.post('/:invoiceId/withdraw', maxForm, async (c) => {
  const id = invoiceId.safeParse(c.req.param('invoiceId'))
  if (!id.success) return c.notFound()
  const invoice = await scopedInvoice(c, id.data)
  if (!invoice) return c.notFound()
  if (invoice.role === 'accountant') return c.text('Staff permission required.', 403)
  const input = requestOnlyForm.safeParse(await c.req.parseBody().catch(() => null))
  if (!input.success) return c.text('Open the request again.', 400)
  const actor = c.get('email')
  const result = await c.env.DB.prepare(`UPDATE invoice_refund_request
    SET state = 'withdrawn', withdrawn_by = ?3, withdrawn_at = ?4
    WHERE id = ?1 AND invoice_id = ?2 AND state = 'requested' AND (requested_by = ?3 OR ?5 = 'owner')`)
    .bind(input.data.requestId, invoice.id, actor, new Date().toISOString(), invoice.role)
    .run()
  const path = `/portal/refunds/${invoice.id}`
  if (result.meta.changes === 1) return c.redirect(path, 303)
  return c.text('Only an undecided request can be withdrawn, by its requester or the Owner.', 409)
})

// The branch Owner asks Admin for the credit note of an approved request, or
// asks again after Admin could not be reached.
refundRoutes.post('/:invoiceId/credit-note', maxForm, async (c) => {
  const id = invoiceId.safeParse(c.req.param('invoiceId'))
  if (!id.success) return c.notFound()
  const invoice = await scopedInvoice(c, id.data)
  if (!invoice) return c.notFound()
  if (invoice.role !== 'owner') return c.text('Branch owner permission required.', 403)
  if (!creditNoteTarget(c.env)) return c.text('Credit notes are not connected here.', 503)
  const form = z
    .strictObject({ requestId, creditReason: creditNoteReasonSchema.optional() })
    .safeParse(await c.req.parseBody().catch(() => null))
  if (!form.success) return c.text('Open the request again.', 400)
  const { requestId: request, creditReason } = form.data
  const path = `/portal/refunds/${invoice.id}`
  if (creditReason) {
    // A request approved before credit notes were connected gets its reason now, once.
    await c.env.DB.prepare(`UPDATE invoice_refund_request SET credit_reason = ?3
      WHERE id = ?1 AND invoice_id = ?2 AND state = 'approved' AND credit_reason IS NULL`)
      .bind(request, invoice.id, creditReason)
      .run()
  }
  const requeued = await requeueCreditNoteStatement(c.env, request, Date.now()).run()
  if (requeued.meta.changes === 1) {
    c.executionCtx.waitUntil(sendNow(c, request, invoice.id))
    return c.redirect(path, 303)
  }
  await askForCreditNote(c, request, invoice.id)
  return c.redirect(path, 303)
})

// A Manager or Owner records how the money went back once the credit note exists.
refundRoutes.post('/:invoiceId/payout', maxForm, async (c) => {
  const id = invoiceId.safeParse(c.req.param('invoiceId'))
  if (!id.success) return c.notFound()
  const invoice = await scopedInvoice(c, id.data)
  if (!invoice) return c.notFound()
  if (invoice.role === 'accountant') return c.text('Staff permission required.', 403)
  const input = payoutForm.safeParse(await c.req.parseBody().catch(() => null))
  if (!input.success) return c.text('Choose how and when the refund was paid.', 400)
  const { requestId: request, method: paidBy, reference, paidOn } = input.data
  if (paidBy !== 'cash' && reference.length < 4) {
    return c.text('Enter the payment reference (at least 4 characters).', 400)
  }
  if (paidOn > istToday(new Date())) return c.text('A refund cannot be paid in the future.', 400)
  const result = await c.env.DB.prepare(`UPDATE invoice_refund_request
    SET state = 'paid_out', paid_out_method = ?3, paid_out_reference = ?4, paid_out_on = ?5,
      paid_out_by = ?6, paid_out_at = ?7
    WHERE id = ?1 AND invoice_id = ?2 AND state = 'credit_note_issued'
      AND ?5 >= (SELECT date(cn.issued_at, '+330 minutes') FROM issued_credit_note cn
        WHERE cn.id = invoice_refund_request.credit_note_id)`)
    .bind(
      request,
      invoice.id,
      paidBy,
      paidBy === 'cash' && !reference ? null : reference,
      paidOn,
      c.get('email'),
      new Date().toISOString(),
    )
    .run()
  const path = `/portal/refunds/${invoice.id}`
  if (result.meta.changes === 1) return c.redirect(path, 303)
  return c.text('Record the refund once its credit note is issued, on or after its date.', 409)
})

import { signRequest } from '@rgss/business'
import {
  CREDIT_NOTE_RESPONSE_MAX_BYTES,
  type CreditNoteCommand,
  type CreditNoteDocument,
  creditNoteDocumentSchema,
  creditNoteResponseSchema,
} from '@rgss/types'
import { snapshotHash } from './contracts'
import type { InvoiceEnv } from './env'

/**
 * Credit notes for approved refunds (finance-platform design SM-3 to SM-5).
 * The portal never numbers a tax document: it asks Admin, which issues the
 * credit note in Neon and answers with it. The request is pinned when the
 * Owner approves, so every retry sends the same bytes and Admin answers the
 * same credit note.
 */

const MINUTE = 60_000
const LEASE_MS = 2 * MINUTE
/** Retries stop after a day; the Owner can ask again from the refund page. */
const GIVE_UP_MS = 24 * 60 * MINUTE

export const creditNoteDocumentKey = (id: string) => `credit-notes/${id}.json`
export const creditNotePdfKey = (id: string) => `credit-notes/${id}.pdf`

export function creditNoteTarget(env: InvoiceEnv): { url: string; secret: string } | null {
  const url = URL.parse(env.INVOICE_COMMANDS_URL ?? '')
  const secret = env.INVOICE_COMMANDS_SECRET
  if (url?.protocol !== 'https:' || !secret || secret.length < 32) return null
  return { url: url.href, secret }
}

export interface ApprovedRefund {
  id: string
  invoice_id: string
  branch_id: string
  invoice_number: string
  amount_paise: number
  lines: string
  reason: string
  requested_by: string
  credit_reason: CreditNoteCommand['reason']
  decided_by: string
  decided_at: string
}

/** The request Admin receives for an approved refund, pinned once. */
export function creditNoteCommandBody(env: InvoiceEnv, refund: ApprovedRefund): string {
  const command: CreditNoteCommand = {
    version: 1,
    type: 'credit_note.request',
    source: env.BILLING_SOURCE,
    requestId: refund.id,
    invoiceId: refund.invoice_id,
    branchId: refund.branch_id,
    invoiceNumber: refund.invoice_number,
    amountPaise: refund.amount_paise,
    lineNumbers: JSON.parse(refund.lines) as number[],
    reason: refund.credit_reason,
    note: refund.reason.trim().slice(0, 500),
    requestedBy: refund.requested_by,
    approvedBy: refund.decided_by,
    approvedAt: refund.decided_at,
  }
  return JSON.stringify(command)
}

/** Queue the credit-note request of an approved refund (approved → credit_note_pending). */
export function queueCreditNoteStatements(
  env: InvoiceEnv,
  requestId: string,
  body: string,
  now: number,
): D1PreparedStatement[] {
  return [
    env.DB.prepare(`INSERT INTO invoice_credit_note_command (request_id, body, created_at, due_at)
      SELECT ?1, ?2, ?3, ?3 FROM invoice_refund_request WHERE id = ?1 AND state = 'approved'
      ON CONFLICT DO NOTHING`).bind(requestId, body, now),
    env.DB.prepare(`UPDATE invoice_refund_request SET state = 'credit_note_pending'
      WHERE id = ?1 AND state = 'approved'
        AND EXISTS (SELECT 1 FROM invoice_credit_note_command WHERE request_id = ?1)`).bind(
      requestId,
    ),
  ]
}

/** Ask again after retries ran out or Admin rejected the request (failed → queued). */
export function requeueCreditNoteStatement(env: InvoiceEnv, requestId: string, now: number) {
  return env.DB.prepare(`UPDATE invoice_credit_note_command
    SET state = 'queued', due_at = ?2, finished_at = NULL
    WHERE request_id = ?1 AND state = 'failed'`).bind(requestId, now)
}

interface Claim {
  attempts: number
  firstAttemptAt: number
  body: string
}

/** Send one queued credit-note request now, outside the scheduled sweep. */
export async function sendCreditNoteCommand(env: InvoiceEnv, requestId: string): Promise<void> {
  const target = creditNoteTarget(env)
  if (!target) return
  const now = Date.now()
  const claim = await env.DB.prepare(`
    UPDATE invoice_credit_note_command SET state = 'sending', attempts = attempts + 1,
      first_attempt_at = COALESCE(first_attempt_at, ?1), due_at = ?1 + ?2
    WHERE request_id = ?3 AND state IN ('queued', 'retry', 'sending') AND due_at <= ?1
    RETURNING attempts, first_attempt_at AS firstAttemptAt, body
  `)
    .bind(now, LEASE_MS, requestId)
    .first<Claim>()
  if (!claim) return
  const stillMine = "request_id = ?1 AND state = 'sending' AND attempts = ?2"

  const settle = async (failure: string, status: number | null, retryable: boolean) => {
    const at = Date.now()
    const state = retryable && at - claim.firstAttemptAt < GIVE_UP_MS ? 'retry' : 'failed'
    await env.DB.prepare(`UPDATE invoice_credit_note_command SET state = ?3, failure = ?4,
        last_status = ?5, due_at = ?6, finished_at = CASE WHEN ?3 = 'failed' THEN ?7 END
      WHERE ${stillMine}`)
      .bind(
        requestId,
        claim.attempts,
        state,
        failure,
        status,
        at + Math.min(30, 2 ** claim.attempts) * MINUTE,
        at,
      )
      .run()
  }

  let response: Response
  try {
    const timestamp = Date.now()
    const signature = await signRequest({ secret: target.secret, body: claim.body, timestamp })
    response = await fetch(target.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-rgss-signature': signature,
        'x-rgss-timestamp': String(timestamp),
      },
      body: claim.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    await settle('admin_unreachable', null, true)
    return
  }
  if (response.status !== 201 && response.status !== 409) {
    await response.body?.cancel()
    const retryable = response.status >= 500 || response.status === 429
    await settle(
      retryable ? 'admin_unavailable' : `admin_rejected_${response.status}`,
      response.status,
      retryable,
    )
    return
  }
  const text = await response.text()
  let answer: ReturnType<typeof creditNoteResponseSchema.safeParse> | null = null
  try {
    answer =
      text.length <= CREDIT_NOTE_RESPONSE_MAX_BYTES
        ? creditNoteResponseSchema.safeParse(JSON.parse(text))
        : null
  } catch {
    answer = null
  }
  if (!answer?.success) {
    await settle('admin_answer_unreadable', response.status, true)
    return
  }
  const result = answer.data

  if (result.type === 'credit_note.refused') {
    if (response.status !== 409 || result.requestId !== requestId) {
      await settle('admin_answer_mismatch', response.status, false)
      return
    }
    await env.DB.batch([
      env.DB.prepare(`UPDATE invoice_refund_request SET state = 'credit_note_refused',
          refused_code = ?2, refused_message = ?3
        WHERE id = ?1 AND state = 'credit_note_pending'`).bind(
        requestId,
        result.code,
        result.message,
      ),
      env.DB.prepare(`UPDATE invoice_credit_note_command SET state = 'refused', last_status = 409,
          finished_at = ?3, failure = NULL WHERE ${stillMine}`).bind(
        requestId,
        claim.attempts,
        Date.now(),
      ),
    ])
    return
  }

  const note = result.creditNote
  const refund = await env.DB.prepare(`SELECT r.invoice_id, r.amount_paise, r.credit_reason,
      r.decided_by, i.branch_id
    FROM invoice_refund_request r JOIN issued_invoice i ON i.id = r.invoice_id WHERE r.id = ?1`)
    .bind(requestId)
    .first<{
      invoice_id: string
      amount_paise: number
      credit_reason: string
      decided_by: string
      branch_id: string
    }>()
  if (
    response.status !== 201 ||
    !refund ||
    note.refundRequestId !== requestId ||
    note.invoiceId !== refund.invoice_id ||
    note.branchId !== refund.branch_id ||
    note.totals.amountPaise !== refund.amount_paise ||
    note.reason !== refund.credit_reason
  ) {
    await settle('admin_answer_mismatch', response.status, false)
    return
  }
  await storeCreditNote(env, note, requestId, refund.decided_by, claim.attempts, response.status)
}

/**
 * Keep the credit note exactly as Admin issued it, close the request, and
 * queue the customer's email (SM-1) when the credit note is reviewed and the
 * customer has an address.
 */
async function storeCreditNote(
  env: InvoiceEnv,
  note: CreditNoteDocument,
  requestId: string,
  approvedBy: string,
  attempts: number,
  status: number,
): Promise<void> {
  const key = creditNoteDocumentKey(note.id)
  // A retry after a stored copy keeps the first copy; Admin answers the same document.
  await env.FILES.put(key, JSON.stringify(note), {
    onlyIf: { etagDoesNotMatch: '*' },
    httpMetadata: { contentType: 'application/json' },
  })
  const stored = await env.FILES.get(key)
  if (!stored) throw new Error('The credit note could not be stored')
  const storedText = await stored.text()
  const saved = creditNoteDocumentSchema.parse(JSON.parse(storedText))
  const hash = await snapshotHash(storedText)
  const now = Date.now()
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO issued_credit_note (id, credit_note_number, branch_id, invoice_id,
        refund_request_id, issued_at, financial_year, reason, tax_review_status, amount_paise,
        taxable_value_paise, cgst_paise, sgst_paise, gst_paise, snapshot_key, snapshot_hash, received_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
      ON CONFLICT DO NOTHING`).bind(
      saved.id,
      saved.number,
      saved.branchId,
      saved.invoiceId,
      requestId,
      saved.issuedAt,
      saved.financialYear,
      saved.reason,
      saved.taxReviewStatus,
      saved.totals.amountPaise,
      saved.totals.taxableValuePaise,
      saved.totals.cgstPaise,
      saved.totals.sgstPaise,
      saved.totals.gstPaise,
      key,
      hash,
      now,
    ),
    ...saved.lines.map((line) =>
      env.DB.prepare(`INSERT INTO credit_note_line_fact (credit_note_id, line_number, description,
          sac_code, rate_bps, amount_paise, taxable_value_paise, cgst_paise, sgst_paise)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) ON CONFLICT DO NOTHING`).bind(
        saved.id,
        line.lineNumber,
        line.name,
        line.sacCode,
        line.rateBps,
        line.amountPaise,
        line.taxableValuePaise,
        line.cgstPaise,
        line.sgstPaise,
      ),
    ),
    ...(saved.taxReviewStatus === 'reviewed' && saved.customer.email
      ? [
          env.DB.prepare(`INSERT INTO invoice_delivery (operation_id, invoice_id, credit_note_id,
              requested_by, requested_at, due_at)
            SELECT 'credit-note:' || cn.id, cn.invoice_id, cn.id, ?2, ?3, ?3
            FROM issued_credit_note cn WHERE cn.id = ?1
            ON CONFLICT DO NOTHING`).bind(saved.id, approvedBy, now),
        ]
      : []),
    env.DB.prepare(`UPDATE invoice_refund_request SET state = 'credit_note_issued', credit_note_id = ?2
      WHERE id = ?1 AND state = 'credit_note_pending'`).bind(requestId, saved.id),
    env.DB.prepare(`UPDATE invoice_credit_note_command SET state = 'issued', last_status = ?3,
        finished_at = ?4, failure = NULL
      WHERE request_id = ?1 AND state = 'sending' AND attempts = ?2`).bind(
      requestId,
      attempts,
      status,
      now,
    ),
  ])
}

/** Send every due credit-note request (the five-minute sweep). */
export async function dispatchDueCreditNotes(env: InvoiceEnv): Promise<void> {
  if (!creditNoteTarget(env)) return
  const { results } = await env.DB.prepare(`SELECT request_id FROM invoice_credit_note_command
    WHERE state IN ('queued', 'retry', 'sending') AND due_at <= ?1 ORDER BY due_at, request_id LIMIT 10`)
    .bind(Date.now())
    .all<{ request_id: string }>()
  for (const { request_id } of results) await sendCreditNoteCommand(env, request_id)
}

export interface StoredCreditNote {
  id: string
  snapshot_key: string
  snapshot_hash: string
}

/** A stored credit note, checked against the hash recorded when it arrived. */
export async function loadCreditNote(
  env: InvoiceEnv,
  row: Pick<StoredCreditNote, 'snapshot_key' | 'snapshot_hash'>,
): Promise<CreditNoteDocument> {
  const stored = await env.FILES.get(row.snapshot_key)
  if (!stored) throw new Error('Stored credit note is missing')
  const text = await stored.text()
  if ((await snapshotHash(text)) !== row.snapshot_hash) {
    throw new Error('Stored credit note does not match its record')
  }
  return creditNoteDocumentSchema.parse(JSON.parse(text))
}

import {
  buildCreditNoteEmailHtml,
  buildInvoiceEmailHtml,
  formatSplitPayment,
  hasCompleteInvoicePdf,
  invoiceFileStem,
  sharedRatePercentLabel,
} from '@rgss/business'
import {
  CREDIT_NOTE_REASON_LABELS,
  type CreditNoteDocument,
  type invoiceIssueEventSchema,
} from '@rgss/types'
import type { output } from 'zod'
import { type InvoiceRecord, pdfKey, snapshotHash } from './contracts'
import { creditNotePdfKey, loadCreditNote, type StoredCreditNote } from './credit-notes'
import type { InvoiceEnv } from './env'
import { loadSnapshot } from './snapshot'

const MINUTE = 60_000
const MAX_ATTEMPTS = 4
const RETRY_WINDOW = 12 * 60 * MINUTE
export const MAX_PDF_BYTES = 2 * 1024 * 1024

export const INVOICE_CALLBACK_TAG_NAME = 'rgss_invoice_delivery'

interface Attempt {
  attempts: number
  first_attempt_at: number
  request_hash: string | null
  callback_tag: string | null
  requested_by: string | null
}

/** One email operation: the invoice's own email, or one of its credit notes'. */
export type InvoiceDelivery = InvoiceRecord & {
  operation_id: string
  credit_note_id: string | null
}

type Snapshot = output<typeof invoiceIssueEventSchema>

function sender(env: InvoiceEnv) {
  if (env.INVOICE_EMAIL_ENABLED !== 'true' || !env.RESEND_API_KEY || !env.RESEND_FROM_EMAIL)
    return null
  return { key: env.RESEND_API_KEY, from: env.RESEND_FROM_EMAIL }
}

export function isInvoiceEmailEnabled(env: InvoiceEnv): boolean {
  return sender(env) !== null
}

type Emailable = Pick<Snapshot, 'bookingId' | 'invoice'>

/**
 * The invoices a customer is emailed: a paid service invoice of a booking and
 * a paid membership purchase, both with reviewed tax rates. Provisional (test)
 * invoices and the ₹0 membership session records are never emailed.
 */
function eligibleRecipient({ bookingId, invoice }: Emailable): string | null {
  const kind =
    (invoice.invoiceType === 'service' && bookingId !== null) ||
    (invoice.invoiceType === 'membership_purchase' && bookingId === null)
  if (!kind || invoice.taxReviewStatus !== 'reviewed') return null
  return invoice.customer.email ?? null
}

/** Whether an issued invoice may queue its automatic email. */
export function isAutomaticDeliveryEligible(snapshot: Emailable): boolean {
  return snapshot.invoice.paymentStatus === 'paid' && eligibleRecipient(snapshot) !== null
}

export function manualRecipient(snapshot: Snapshot): string | null {
  return snapshot.invoice.paymentStatus === 'paid' ? eligibleRecipient(snapshot) : null
}

/** The customer email: the same branded message Admin sends, plus a plain-text copy. */
function invoiceEmail(snapshot: Snapshot) {
  const { invoice } = snapshot
  const payment = invoice.paymentTenders
    ? formatSplitPayment(invoice.paymentTenders)
    : { cash: 'Cash', upi: 'UPI', card: 'Card', online: 'Online' }[invoice.paymentMethod]
  const { subject, html } = buildInvoiceEmailHtml({
    customerName: invoice.customer.name,
    invoiceNumber: invoice.invoiceNumber,
    bookingNumber: invoice.bookingNumber ?? null,
    items: invoice.items.map((item) => ({
      name: item.name,
      staff: item.staffName ?? null,
      pricePaise: item.totalPricePaise,
    })),
    subtotalPaise: invoice.totals.subtotalPaise,
    discountPaise: invoice.totals.discountPaise,
    taxableValuePaise: invoice.totals.taxableValuePaise,
    gstPaise: invoice.totals.gstPaise,
    cgstPaise: invoice.totals.cgstPaise,
    sgstPaise: invoice.totals.sgstPaise,
    ratePercentLabel: sharedRatePercentLabel(invoice.items.map((item) => item.rateBps ?? null)),
    totalPaise: invoice.totals.totalPaise,
    gemsEarned: invoice.gemsEarned ?? 0,
    paymentMethod: payment,
    issuedAt: new Date(invoice.issuedAt),
    issuerName: invoice.seller.legalName ?? invoice.seller.name,
    issuerGstin: invoice.seller.gstin ?? null,
    issuerAddressLines: invoice.seller.addressLines,
    provisional: invoice.taxReviewStatus === 'provisional',
  })
  const text = [
    `Thank you for visiting ${invoice.seller.name}.`,
    `Your invoice ${invoice.invoiceNumber} is attached as a PDF.`,
    invoice.bookingNumber ? `Booking ${invoice.bookingNumber}.` : null,
    'Reply to this email or call your branch with any question.',
  ]
    .filter(Boolean)
    .join('\n')
  return { subject, html, text }
}

/** The credit-note email, with a plain-text copy. */
function creditNoteEmail(note: CreditNoteDocument) {
  const { subject, html } = buildCreditNoteEmailHtml({
    customerName: note.customer.name,
    creditNoteNumber: note.number,
    issuedAt: new Date(note.issuedAt),
    invoiceNumber: note.invoiceNumber,
    invoiceIssuedAt: new Date(note.invoiceIssuedAt),
    reasonLabel: CREDIT_NOTE_REASON_LABELS[note.reason],
    items: note.lines.map((line) => ({ name: line.name, pricePaise: line.amountPaise })),
    taxableValuePaise: note.totals.taxableValuePaise,
    cgstPaise: note.totals.cgstPaise,
    sgstPaise: note.totals.sgstPaise,
    amountPaise: note.totals.amountPaise,
    issuerName: note.seller.legalName ?? note.seller.name,
    issuerGstin: note.seller.gstin,
    issuerAddressLines: note.seller.addressLines,
    provisional: note.taxReviewStatus === 'provisional',
  })
  const text = [
    `Credit note ${note.number} against invoice ${note.invoiceNumber} is attached as a PDF.`,
    'The amount is refunded to you separately; your branch will confirm how and when.',
    'Reply to this email or call your branch with any question.',
  ].join('\n')
  return { subject, html, text }
}

/** What an operation emails: its recipient, attachment and message. */
async function emailDocument(env: InvoiceEnv, invoice: InvoiceDelivery, isManual: boolean) {
  if (invoice.credit_note_id) {
    const row = await env.DB.prepare(
      'SELECT id, snapshot_key, snapshot_hash FROM issued_credit_note WHERE id = ?1 AND invoice_id = ?2',
    )
      .bind(invoice.credit_note_id, invoice.id)
      .first<StoredCreditNote>()
    if (!row) throw new Error('Credit note record missing')
    const note = await loadCreditNote(env, row)
    return {
      // A test credit note, like a test invoice, is never emailed.
      address: note.taxReviewStatus === 'reviewed' ? note.customer.email : null,
      key: creditNotePdfKey(note.id),
      message: creditNoteEmail(note),
      filename: `${invoiceFileStem(note.number)}.pdf`,
      creditNote: row,
    }
  }
  const snapshot = await loadSnapshot(env.FILES, invoice)
  const address = isManual
    ? manualRecipient(snapshot)
    : snapshot.delivery
      ? eligibleRecipient(snapshot)
      : null
  return {
    address,
    key: pdfKey(invoice),
    message: invoiceEmail(snapshot),
    filename: `${invoiceFileStem(snapshot.invoice.invoiceNumber)}.pdf`,
    creditNote: null,
  }
}

/** Run one invoice's due operations now, outside the scheduled sweep. */
export async function dispatchInvoice(env: InvoiceEnv, invoiceId: string): Promise<void> {
  if (!isInvoiceEmailEnabled(env)) return
  const { results } = await env.DB.prepare(`
    SELECT d.operation_id, d.credit_note_id, i.* FROM invoice_delivery d
    JOIN issued_invoice i ON i.id = d.invoice_id
    WHERE d.invoice_id = ? AND d.state IN ('queued', 'retry') AND d.due_at <= ?
    ORDER BY d.due_at, d.operation_id LIMIT 3
  `)
    .bind(invoiceId, Date.now())
    .all<InvoiceDelivery>()
  for (const invoice of results) await env.PDF.getByName(invoice.id).deliver(invoice)
}

export async function dispatchDue(env: InvoiceEnv): Promise<void> {
  if (!isInvoiceEmailEnabled(env)) return
  const now = Date.now()
  const { results } = await env.DB.prepare(`
    SELECT d.operation_id, d.credit_note_id, i.* FROM invoice_delivery d
    JOIN issued_invoice i ON i.id = d.invoice_id
    WHERE d.state IN ('queued', 'retry', 'sending') AND d.due_at <= ?
    ORDER BY d.due_at, d.invoice_id, d.operation_id LIMIT 10
  `)
    .bind(now)
    .all<InvoiceDelivery>()
  const deliveries = await Promise.allSettled(
    results.map((invoice) => env.PDF.getByName(invoice.id).deliver(invoice)),
  )
  if (deliveries.some((result) => result.status === 'rejected')) {
    throw new Error('One or more invoice operations need another queue sweep')
  }
}

export async function deliverInvoice(
  env: InvoiceEnv,
  invoice: InvoiceDelivery,
  ensurePdf: (creditNote: StoredCreditNote | null) => Promise<void>,
): Promise<void> {
  const provider = sender(env)
  if (!provider) return
  const now = Date.now()
  const attempt = await env.DB.prepare(`
    UPDATE invoice_delivery SET state = 'sending', due_at = ?, attempts = attempts + 1,
      first_attempt_at = COALESCE(first_attempt_at, ?)
    WHERE operation_id = ? AND invoice_id = ? AND state IN ('queued', 'retry', 'sending') AND due_at <= ?
    RETURNING attempts, first_attempt_at, request_hash, callback_tag, requested_by
  `)
    .bind(now + 3 * MINUTE, now, invoice.operation_id, invoice.id, now)
    .first<Attempt>()
  if (!attempt) return

  const finish = async (
    state: 'accepted' | 'failed' | 'uncertain' | 'retry',
    failure: string | null,
    providerId: string | null = null,
  ) => {
    const due = Date.now() + Math.min(15, 2 ** attempt.attempts) * MINUTE
    await env.DB.prepare(`
      UPDATE invoice_delivery SET state = ?, due_at = ?, failure = ?, provider_id = ?
      WHERE operation_id = ? AND state = 'sending' AND attempts = ?
    `)
      .bind(state, due, failure, providerId, invoice.operation_id, attempt.attempts)
      .run()
  }

  if (attempt.attempts > MAX_ATTEMPTS || now - attempt.first_attempt_at >= RETRY_WINDOW) {
    await finish(attempt.request_hash ? 'uncertain' : 'failed', 'retry_window_closed')
    return
  }

  const isManual = attempt.requested_by !== null
  // A request pinned before callback correlation must retry its original untagged body.
  const callbackTag =
    attempt.callback_tag ?? (attempt.request_hash === null ? crypto.randomUUID() : null)
  let body: string
  try {
    const document = await emailDocument(env, invoice, isManual)
    if (!document.address) {
      await finish('failed', 'invoice_not_eligible')
      return
    }
    await ensurePdf(document.creditNote)
    const pdf = await env.FILES.get(document.key)
    if (!pdf || pdf.size > MAX_PDF_BYTES) throw new Error('Invoice attachment unavailable')
    const bytes = new Uint8Array(await pdf.arrayBuffer())
    if (!hasCompleteInvoicePdf(bytes)) throw new Error('Invoice attachment is incomplete')
    const { message } = document
    body = JSON.stringify({
      from: provider.from,
      to: [document.address],
      subject: message.subject,
      html: message.html,
      text: message.text,
      attachments: [{ filename: document.filename, content: bytes.toBase64() }],
      ...(callbackTag ? { tags: [{ name: INVOICE_CALLBACK_TAG_NAME, value: callbackTag }] } : {}),
    })
  } catch {
    const terminal = attempt.request_hash ? 'uncertain' : 'failed'
    await finish(attempt.attempts === MAX_ATTEMPTS ? terminal : 'retry', 'attachment_unavailable')
    return
  }

  const hash = await snapshotHash(body)
  if (attempt.request_hash && attempt.request_hash !== hash) {
    await finish('uncertain', 'request_changed')
    return
  }
  const written = await env.DB.prepare(`
    UPDATE invoice_delivery SET request_hash = ?, callback_tag = ?
    WHERE operation_id = ? AND state = 'sending' AND attempts = ? AND due_at > ?
  `)
    .bind(hash, callbackTag, invoice.operation_id, attempt.attempts, Date.now() + 15_000)
    .run()
  if (!written.meta.changes) return

  let result: Response
  try {
    const operation = isManual ? `resend/${invoice.operation_id}` : 'initial'
    result = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${provider.key}`,
        'content-type': 'application/json',
        'idempotency-key': `rgss/${env.BILLING_SOURCE}/${invoice.snapshot_hash}/${operation}`,
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
      body,
    })
  } catch {
    await finish(
      attempt.attempts === MAX_ATTEMPTS ? 'uncertain' : 'retry',
      'provider_response_missing',
    )
    return
  }

  if (result.ok) {
    const receipt: unknown = await result.json().catch(() => null)
    const id = receipt && typeof receipt === 'object' && 'id' in receipt ? receipt.id : null
    if (typeof id === 'string' && id.length > 0 && id.length <= 128) {
      await finish('accepted', null, id)
    } else {
      await finish(
        attempt.attempts === MAX_ATTEMPTS ? 'uncertain' : 'retry',
        'provider_receipt_missing',
      )
    }
  } else {
    if (result.status === 429) {
      const error: unknown = await result.json().catch(() => null)
      const name = error && typeof error === 'object' && 'name' in error ? error.name : null
      if (name === 'daily_quota_exceeded' || name === 'monthly_quota_exceeded') {
        // An earlier pinned request may have reached the provider before this rejection.
        await finish(attempt.request_hash ? 'uncertain' : 'failed', name)
        return
      }
    } else {
      await result.body?.cancel()
    }
    if (result.status === 409 || (result.status < 500 && result.status !== 429)) {
      await finish(
        result.status === 409 || attempt.request_hash ? 'uncertain' : 'failed',
        'provider_rejected',
      )
    } else {
      await finish(
        attempt.attempts === MAX_ATTEMPTS ? 'uncertain' : 'retry',
        'provider_unavailable',
      )
    }
  }
}

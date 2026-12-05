import { z } from 'zod'

/**
 * Credit notes (CGST Act s.34; finance-platform design SM-3 to SM-5). The
 * invoice portal asks Admin for one with a signed `credit_note.request`; Admin
 * issues it in Neon and answers with the issued document or a refusal. A
 * retried request returns the same document.
 */

export const CREDIT_NOTE_COMMAND_MAX_BYTES = 8 * 1024
export const CREDIT_NOTE_RESPONSE_MAX_BYTES = 64 * 1024
/** A credit-note number is at most 16 characters (CGST Rules r.53(1A), r.46). */
export const CREDIT_NOTE_NUMBER_MAX_LENGTH = 16

/** Both reasons reduce GST under s.34(1); anything else needs the CA. */
export const creditNoteReasonSchema = z.enum(['deficient_service', 'excess_charged'])
export type CreditNoteReason = z.infer<typeof creditNoteReasonSchema>

export const CREDIT_NOTE_REASON_LABELS: Record<CreditNoteReason, string> = {
  deficient_service: 'Service found deficient',
  excess_charged: 'Charged more than due',
}

const paise = z.int().min(0).max(9_999_999_999)
const positivePaise = z.int().min(1).max(9_999_999_999)
const lineNumber = z.int().min(1).max(60)
const id = z.string().min(1).max(80)
const note = z.string().trim().min(1).max(500)
const email = z.email().max(254)

export const creditNoteCommandSchema = z
  .strictObject({
    version: z.literal(1),
    type: z.literal('credit_note.request'),
    /** The portal's billing source, e.g. `staging` or `production`. */
    source: z.string().min(1).max(40),
    /** The refund request id: the idempotency key of the credit note. */
    requestId: z.uuidv4(),
    invoiceId: id,
    branchId: id,
    invoiceNumber: z.string().min(1).max(CREDIT_NOTE_NUMBER_MAX_LENGTH),
    amountPaise: positivePaise,
    /** Invoice lines (1-based, in invoice order) the amount is shared across. */
    lineNumbers: z.array(lineNumber).min(1).max(60),
    reason: creditNoteReasonSchema,
    note,
    requestedBy: email,
    approvedBy: email,
    approvedAt: z.iso.datetime(),
  })
  .refine(({ lineNumbers }) => new Set(lineNumbers).size === lineNumbers.length, {
    message: 'Each invoice line appears once.',
    path: ['lineNumbers'],
  })
export type CreditNoteCommand = z.infer<typeof creditNoteCommandSchema>

export const creditNoteLineSchema = z.strictObject({
  lineNumber,
  name: z.string().min(1).max(200),
  sacCode: z
    .string()
    .regex(/^\d{4,8}$/)
    .nullable(),
  rateBps: z.int().min(0).max(2800),
  amountPaise: positivePaise,
  taxableValuePaise: paise,
  cgstPaise: paise,
  sgstPaise: paise,
})
export type CreditNoteLine = z.infer<typeof creditNoteLineSchema>

export const creditNoteDocumentSchema = z.strictObject({
  id,
  number: z.string().min(1).max(CREDIT_NOTE_NUMBER_MAX_LENGTH),
  branchId: id,
  invoiceId: id,
  invoiceNumber: z.string().min(1).max(CREDIT_NOTE_NUMBER_MAX_LENGTH),
  invoiceIssuedAt: z.iso.datetime(),
  issuedAt: z.iso.datetime(),
  financialYear: z.string().regex(/^\d{4}$/),
  sequenceNumber: z.int().min(1),
  reason: creditNoteReasonSchema,
  note,
  taxReviewStatus: z.enum(['provisional', 'reviewed']),
  refundRequestId: z.uuidv4(),
  seller: z.strictObject({
    name: z.string().min(1).max(200),
    legalName: z.string().max(200).nullable(),
    gstin: z.string().max(15).nullable(),
    addressLines: z.array(z.string().max(200)).max(8),
    state: z.string().max(80).nullable(),
  }),
  customer: z.strictObject({
    name: z.string().min(1).max(200),
    email: z.string().max(254).nullable(),
  }),
  lines: z.array(creditNoteLineSchema).min(1).max(60),
  totals: z.strictObject({
    amountPaise: positivePaise,
    taxableValuePaise: paise,
    cgstPaise: paise,
    sgstPaise: paise,
    gstPaise: paise,
  }),
})
export type CreditNoteDocument = z.infer<typeof creditNoteDocumentSchema>

export const creditNoteRefusalCodeSchema = z.enum([
  /** No invoice with that id, number and branch. */
  'invoice_not_found',
  /** The invoice is not a paid service or membership invoice with amounts. */
  'invoice_not_creditable',
  /** The invoice predates per-line tax records, so its lines can't be credited. */
  'invoice_not_itemised',
  'line_not_found',
  /** The amount is more than the chosen lines have left to credit. */
  'exceeds_remaining',
  /** The request id was used for a different credit note. */
  'request_conflict',
  /**
   * A membership purchase: the refund needs more of the membership's minutes
   * than are still unused (finance-platform FD-9).
   */
  'minutes_in_use',
])
export type CreditNoteRefusalCode = z.infer<typeof creditNoteRefusalCodeSchema>

export const creditNoteResponseSchema = z.discriminatedUnion('type', [
  z.strictObject({
    version: z.literal(1),
    type: z.literal('credit_note.issued'),
    creditNote: creditNoteDocumentSchema,
  }),
  z.strictObject({
    version: z.literal(1),
    type: z.literal('credit_note.refused'),
    requestId: z.uuidv4(),
    code: creditNoteRefusalCodeSchema,
    message: z.string().min(1).max(300),
  }),
])
export type CreditNoteResponse = z.infer<typeof creditNoteResponseSchema>

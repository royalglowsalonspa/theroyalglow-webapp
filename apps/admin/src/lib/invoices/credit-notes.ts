/************************************************************
 * Module Name  : invoices/credit-notes (admin)
 * Scope        : Billing — credit notes the invoice portal asks for
 *
 * Description  : After a branch Owner approves a refund in the invoice
 *                portal, the portal asks Admin for a credit note (finance-
 *                platform design SM-3 to SM-5). Admin issues it in Neon, the
 *                only issuer of tax documents, and answers with the issued
 *                document or a refusal the portal shows the Owner.
 *
 * Responsibilities :
 * - issuePortalCreditNote(command) → credit_note.issued | credit_note.refused
 *   A retried request (same source and refund request id) returns the same
 *   credit note; a different request under that id is refused.
 *
 * Notes        : The amount is shared across the chosen lines and taxed by
 *                prepareCreditNote (@rgss/business). Migration 0048 checks the
 *                whole document again at commit, including races with another
 *                credit note of the same invoice. In the same transaction a
 *                service invoice's unspent gems it no longer earns are taken
 *                back (FD-4, 0052) and a membership purchase gives up the
 *                minutes the money bought (FD-9, 0054), refused when they
 *                aren't free.
 ************************************************************/
import { type CreditableLine, financialYearIST, prepareCreditNote } from '@rgss/business'
import {
  type CreditableInvoice,
  creditNoteWriteConflict,
  findCreditNoteForRequest,
  insertCreditNote,
  readCreditableInvoice,
  readCreditNoteDocument,
} from '@rgss/db/queries'
import type { CreditNoteCommand, CreditNoteRefusalCode, CreditNoteResponse } from '@rgss/types'
import { nanoid } from 'nanoid'

function refused(
  command: CreditNoteCommand,
  code: CreditNoteRefusalCode,
  message: string,
): CreditNoteResponse {
  return { version: 1, type: 'credit_note.refused', requestId: command.requestId, code, message }
}

async function issued(id: string): Promise<CreditNoteResponse> {
  const creditNote = await readCreditNoteDocument(id)
  if (!creditNote) throw new Error('An issued credit note could not be read back')
  return { version: 1, type: 'credit_note.issued', creditNote }
}

async function replay(command: CreditNoteCommand): Promise<CreditNoteResponse | null> {
  const existing = await findCreditNoteForRequest(command.source, command.requestId)
  if (!existing) return null
  if (existing.invoiceId !== command.invoiceId || existing.amountPaise !== command.amountPaise) {
    return refused(
      command,
      'request_conflict',
      'This refund request already has a credit note for a different invoice or amount.',
    )
  }
  return issued(existing.id)
}

/** The invoice's lines as credit-note arithmetic needs them, or why it can't credit them. */
function creditableLines(
  invoice: CreditableInvoice,
): CreditableLine[] | { code: CreditNoteRefusalCode; message: string } {
  if (
    invoice.paymentStatus !== 'paid' ||
    !['service', 'membership_purchase'].includes(invoice.invoiceType) ||
    invoice.taxPointAt === null
  ) {
    return {
      code: 'invoice_not_creditable',
      message: 'Only a paid service or membership purchase invoice can be credited.',
    }
  }
  const lines: CreditableLine[] = []
  for (const line of invoice.lines) {
    const { rateBps, taxableValuePaise, taxPaise, cgstPaise, sgstPaise } = line
    if (
      rateBps === null ||
      taxableValuePaise === null ||
      taxPaise === null ||
      cgstPaise === null ||
      sgstPaise === null
    ) {
      lines.length = 0
      break
    }
    lines.push({
      lineNumber: line.lineNumber,
      amountPaise: taxableValuePaise + taxPaise,
      taxableValuePaise,
      cgstPaise,
      sgstPaise,
      rateBps,
      credited: line.credited,
    })
  }
  if (!lines.length || invoice.taxReviewStatus === null || !invoice.issuer.name) {
    return {
      code: 'invoice_not_itemised',
      message: 'This invoice predates per-line tax records, so its lines cannot be credited here.',
    }
  }
  return lines
}

export async function issuePortalCreditNote(
  command: CreditNoteCommand,
  now = new Date(),
): Promise<CreditNoteResponse> {
  const earlier = await replay(command)
  if (earlier) return earlier

  const invoice = await readCreditableInvoice({
    invoiceId: command.invoiceId,
    branchId: command.branchId,
    invoiceNumber: command.invoiceNumber,
  })
  if (!invoice) {
    return refused(command, 'invoice_not_found', 'No invoice with that number at this branch.')
  }
  const lines = creditableLines(invoice)
  if (!Array.isArray(lines)) return refused(command, lines.code, lines.message)
  const chosen = lines.filter((line) => command.lineNumbers.includes(line.lineNumber))
  if (chosen.length !== command.lineNumbers.length) {
    return refused(command, 'line_not_found', 'One of the chosen lines is not on this invoice.')
  }
  const left = chosen.reduce((sum, line) => sum + line.amountPaise - line.credited.amountPaise, 0)
  if (command.amountPaise > left) {
    return refused(
      command,
      'exceeds_remaining',
      'That is more than the chosen lines have left to credit.',
    )
  }
  let prepared: ReturnType<typeof prepareCreditNote>
  try {
    prepared = prepareCreditNote(lines, command.lineNumbers, command.amountPaise)
  } catch {
    return refused(
      command,
      'invoice_not_itemised',
      "This invoice's line tax doesn't reconcile, so it can't be credited here.",
    )
  }
  // A credit note's tax point is never before its invoice's.
  const invoiceTaxPoint = invoice.taxPointAt ?? now
  const taxPointAt = now < invoiceTaxPoint ? invoiceTaxPoint : now
  const id = nanoid()
  try {
    await insertCreditNote({
      id,
      source: command.source,
      refundRequestId: command.requestId,
      invoice,
      financialYear: financialYearIST(taxPointAt),
      reason: command.reason,
      note: command.note,
      taxPointAt,
      requestedBy: command.requestedBy,
      approvedBy: command.approvedBy,
      approvedAt: new Date(command.approvedAt),
      totals: prepared.totals,
      lines: prepared.lines,
    })
  } catch (error) {
    const conflict = creditNoteWriteConflict(error)
    if (conflict === 'replay') {
      const concurrent = await replay(command)
      if (concurrent) return concurrent
    }
    if (conflict === 'line_taken') {
      return refused(
        command,
        'exceeds_remaining',
        'Another credit note took part of these lines first. Review the invoice and ask again.',
      )
    }
    if (conflict === 'minutes_in_use') {
      return refused(
        command,
        'minutes_in_use',
        "A membership refund gives back the minutes its money bought, and this membership doesn't have that many unused (not used, booked or refunded already). Lower the amount, or ask again once booked sessions are cancelled.",
      )
    }
    throw error
  }
  return issued(id)
}

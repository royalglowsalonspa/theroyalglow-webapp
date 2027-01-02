import { conflict, ERROR_CODES } from '@rgss/errors'
import { allocateDiscount, splitIntraState } from './tax'

/**
 * Credit-note arithmetic (CGST Act s.34; finance-platform design SM-4). Pure:
 * callers pass the invoice lines with what earlier credit notes took from each.
 */

/** An invoice line and what earlier credit notes already took from it. */
export type CreditableLine = {
  lineNumber: number
  /** The line's amount after its discount share, GST included. */
  amountPaise: number
  taxableValuePaise: number
  cgstPaise: number
  sgstPaise: number
  rateBps: number
  credited: { amountPaise: number; taxableValuePaise: number; cgstPaise: number; sgstPaise: number }
}

export type CreditedLine = {
  lineNumber: number
  amountPaise: number
  taxableValuePaise: number
  cgstPaise: number
  sgstPaise: number
}

export type CreditNoteTotals = {
  amountPaise: number
  taxableValuePaise: number
  cgstPaise: number
  sgstPaise: number
  gstPaise: number
}

/** Credit-note sequences are shown with at least this many digits. */
export const CREDIT_NOTE_SEQUENCE_DIGITS = 4

/** "RS/CN2627/0012": the branch's invoice prefix, the financial year, the sequence. */
export function formatCreditNoteNumber(
  prefix: string,
  financialYear: string,
  sequence: number,
): string {
  return `${prefix}/CN${financialYear}/${String(sequence).padStart(CREDIT_NOTE_SEQUENCE_DIGITS, '0')}`
}

/** round half up of a × b / c, exactly, for non-negative integers. */
function prorate(a: number, b: number, c: number): number {
  return Number((2n * BigInt(a) * BigInt(b) + BigInt(c)) / (2n * BigInt(c)))
}

/**
 * Share `amountPaise` across the chosen lines in proportion to what each has
 * left to credit (largest remainder, ties to the earlier line).
 *
 * A line's credits reverse its taxable value in proportion to the amount
 * credited so far: after crediting `c` of a line of amount `A` and taxable
 * value `T`, the line has reversed round(T × c / A) of taxable value, the rest
 * of `c` as tax, split CGST = floor(tax / 2), SGST = the rest, as invoices
 * split it. Each credit note takes the difference from the line's earlier
 * credits, so credits never overshoot any part of the line, and crediting all
 * of it reverses exactly what the invoice charged.
 */
export function prepareCreditNote(
  lines: readonly CreditableLine[],
  lineNumbers: readonly number[],
  amountPaise: number,
): { lines: CreditedLine[]; totals: CreditNoteTotals } {
  if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) {
    throw conflict(ERROR_CODES.CONFLICT, 'A credit note needs a positive amount.')
  }
  const chosen = lineNumbers.map((lineNumber) => {
    const line = lines.find((candidate) => candidate.lineNumber === lineNumber)
    if (!line) throw conflict(ERROR_CODES.CONFLICT, `The invoice has no line ${lineNumber}.`)
    return line
  })
  if (new Set(lineNumbers).size !== lineNumbers.length) {
    throw conflict(ERROR_CODES.CONFLICT, 'Each invoice line can be chosen once.')
  }
  chosen.sort((a, b) => a.lineNumber - b.lineNumber)
  const remaining = chosen.map((line) => line.amountPaise - line.credited.amountPaise)
  if (remaining.some((left) => left < 0)) {
    throw new Error('A line was credited more than its amount.')
  }
  const available = remaining.reduce((sum, left) => sum + left, 0)
  if (amountPaise > available) {
    throw conflict(ERROR_CODES.CONFLICT, 'That is more than the chosen lines have left to credit.')
  }
  const shares = allocateDiscount(remaining, amountPaise)
  const credited: CreditedLine[] = []
  chosen.forEach((line, index) => {
    const share = shares[index] ?? 0
    if (share === 0) return
    const creditedAfter = line.credited.amountPaise + share
    const closesLine = creditedAfter === line.amountPaise
    const taxableAfter = closesLine
      ? line.taxableValuePaise
      : prorate(line.taxableValuePaise, creditedAfter, line.amountPaise)
    const { cgstPaise: cgstAfter, sgstPaise: sgstAfter } = closesLine
      ? line
      : splitIntraState(creditedAfter - taxableAfter)
    const taxed = {
      taxableValuePaise: taxableAfter - line.credited.taxableValuePaise,
      cgstPaise: cgstAfter - line.credited.cgstPaise,
      sgstPaise: sgstAfter - line.credited.sgstPaise,
    }
    if (
      taxed.taxableValuePaise < 0 ||
      taxed.cgstPaise < 0 ||
      taxed.sgstPaise < 0 ||
      taxed.taxableValuePaise + taxed.cgstPaise + taxed.sgstPaise !== share
    ) {
      throw new Error(`Line ${line.lineNumber} does not reconcile with its earlier credits.`)
    }
    credited.push({ lineNumber: line.lineNumber, amountPaise: share, ...taxed })
  })
  const totals = credited.reduce<CreditNoteTotals>(
    (sum, line) => ({
      amountPaise: sum.amountPaise + line.amountPaise,
      taxableValuePaise: sum.taxableValuePaise + line.taxableValuePaise,
      cgstPaise: sum.cgstPaise + line.cgstPaise,
      sgstPaise: sum.sgstPaise + line.sgstPaise,
      gstPaise: sum.gstPaise + line.cgstPaise + line.sgstPaise,
    }),
    { amountPaise: 0, taxableValuePaise: 0, cgstPaise: 0, sgstPaise: 0, gstPaise: 0 },
  )
  return { lines: credited, totals }
}

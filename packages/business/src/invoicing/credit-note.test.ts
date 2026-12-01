import { describe, expect, it } from 'vitest'
import { type CreditableLine, formatCreditNoteNumber, prepareCreditNote } from './credit-note'
import { splitInclusive, splitIntraState } from './tax'

const none = { amountPaise: 0, taxableValuePaise: 0, cgstPaise: 0, sgstPaise: 0 }

/** An invoice line taxed the way issuing taxes it. */
function line(lineNumber: number, amountPaise: number, rateBps: number): CreditableLine {
  const { taxablePaise, taxPaise } = splitInclusive(amountPaise, rateBps)
  const { cgstPaise, sgstPaise } = splitIntraState(taxPaise)
  return {
    lineNumber,
    amountPaise,
    taxableValuePaise: taxablePaise,
    cgstPaise,
    sgstPaise,
    rateBps,
    credited: none,
  }
}

describe('prepareCreditNote', () => {
  it('reverses a fully credited line exactly', () => {
    const invoiceLine = line(1, 105_000, 500)
    const { lines, totals } = prepareCreditNote([invoiceLine], [1], 105_000)
    expect(lines).toEqual([
      {
        lineNumber: 1,
        amountPaise: 105_000,
        taxableValuePaise: 100_000,
        cgstPaise: 2_500,
        sgstPaise: 2_500,
      },
    ])
    expect(totals).toEqual({
      amountPaise: 105_000,
      taxableValuePaise: 100_000,
      cgstPaise: 2_500,
      sgstPaise: 2_500,
      gstPaise: 5_000,
    })
  })

  it('reverses taxable value in proportion to the amount credited, odd paisa to SGST', () => {
    const invoiceLine = line(1, 99_999, 1_800)
    const { lines } = prepareCreditNote([invoiceLine], [1], 33_333)
    const taxable = Math.floor(
      (2 * invoiceLine.taxableValuePaise * 33_333 + invoiceLine.amountPaise) /
        (2 * invoiceLine.amountPaise),
    )
    const tax = 33_333 - taxable
    expect(lines[0]).toEqual({
      lineNumber: 1,
      amountPaise: 33_333,
      taxableValuePaise: taxable,
      cgstPaise: Math.floor(tax / 2),
      sgstPaise: tax - Math.floor(tax / 2),
    })
    // Within a paisa of taxing the share on its own at the line rate.
    expect(Math.abs(taxable - splitInclusive(33_333, 1_800).taxablePaise)).toBeLessThanOrEqual(1)
  })

  it('never lets small credits overshoot any part of a line', () => {
    let invoiceLine = line(1, 105, 500)
    const total = { amountPaise: 0, taxableValuePaise: 0, cgstPaise: 0, sgstPaise: 0 }
    for (let step = 0; step < 105; step += 1) {
      const [credit] = prepareCreditNote([invoiceLine], [1], 1).lines
      if (!credit) throw new Error('credit missing')
      total.amountPaise += credit.amountPaise
      total.taxableValuePaise += credit.taxableValuePaise
      total.cgstPaise += credit.cgstPaise
      total.sgstPaise += credit.sgstPaise
      expect(total.taxableValuePaise).toBeLessThanOrEqual(invoiceLine.taxableValuePaise)
      expect(total.cgstPaise).toBeLessThanOrEqual(invoiceLine.cgstPaise)
      expect(total.sgstPaise).toBeLessThanOrEqual(invoiceLine.sgstPaise)
      invoiceLine = { ...invoiceLine, credited: { ...total } }
    }
    expect(total).toEqual({
      amountPaise: 105,
      taxableValuePaise: invoiceLine.taxableValuePaise,
      cgstPaise: invoiceLine.cgstPaise,
      sgstPaise: invoiceLine.sgstPaise,
    })
  })

  it('makes the last credit of a line take the rest of its tax', () => {
    const invoiceLine = line(1, 99_999, 1_800)
    const first = prepareCreditNote([invoiceLine], [1], 33_333).lines[0]
    if (!first) throw new Error('first credit missing')
    const second = prepareCreditNote(
      [{ ...invoiceLine, credited: first }],
      [1],
      invoiceLine.amountPaise - first.amountPaise,
    ).lines[0]
    if (!second) throw new Error('second credit missing')
    expect(first.taxableValuePaise + second.taxableValuePaise).toBe(invoiceLine.taxableValuePaise)
    expect(first.cgstPaise + second.cgstPaise).toBe(invoiceLine.cgstPaise)
    expect(first.sgstPaise + second.sgstPaise).toBe(invoiceLine.sgstPaise)
  })

  it('shares the amount across lines by what each has left, ties to the earlier line', () => {
    const lines = [line(1, 10_000, 500), line(2, 10_000, 1_800), line(3, 5_000, 500)]
    const credit = prepareCreditNote(lines, [2, 1], 10_001)
    expect(credit.lines.map(({ lineNumber, amountPaise }) => [lineNumber, amountPaise])).toEqual([
      [1, 5_001],
      [2, 5_000],
    ])
    expect(credit.totals.amountPaise).toBe(10_001)
    for (const credited of credit.lines) {
      expect(credited.taxableValuePaise + credited.cgstPaise + credited.sgstPaise).toBe(
        credited.amountPaise,
      )
    }
  })

  it('refuses more than the chosen lines have left, unknown lines and repeats', () => {
    const credited = { ...line(1, 10_000, 500), credited: { ...none, amountPaise: 9_000 } }
    expect(() => prepareCreditNote([credited], [1], 1_001)).toThrow(/left to credit/)
    expect(() => prepareCreditNote([credited], [2], 100)).toThrow(/no line 2/)
    expect(() => prepareCreditNote([credited], [1, 1], 100)).toThrow(/once/)
    expect(() => prepareCreditNote([credited], [1], 0)).toThrow(/positive/)
  })
})

describe('formatCreditNoteNumber', () => {
  it('keeps the invoice prefix, its own series and at most 16 characters', () => {
    expect(formatCreditNoteNumber('RS', '2627', 12)).toBe('RS/CN2627/0012')
    expect(formatCreditNoteNumber('ABCD', '2627', 9_999)).toHaveLength(16)
  })
})

import { describe, expect, it } from 'vitest'
import { buildGstr1, type Gstr1Input, type Gstr1Line } from './gstr1'
import { buildGstr3b, GSTR3B_CSV_HEADER, gstr3bRows } from './gstr3b'

const line = (sacCode: string, rateBps: number, taxablePaise: number, gst: number): Gstr1Line => ({
  sacCode,
  rateBps,
  taxablePaise,
  cgstPaise: Math.floor(gst / 2),
  sgstPaise: gst - Math.floor(gst / 2),
})
const input = (overrides: Partial<Gstr1Input> = {}): Gstr1Input => ({
  gstin: '29CHCPR8550F1ZZ',
  month: '2026-11',
  invoiceLines: [],
  creditNoteLines: [],
  invoiceNumbers: [],
  creditNoteNumbers: [],
  sacLabels: { '999721': 'Hair care and barber work', '999723': 'Spa and massage' },
  ...overrides,
})

describe('buildGstr3b', () => {
  it('reports Table 3.1(a) as the month’s invoices less its credit notes, from the GSTR-1 figures', () => {
    const gstr1 = buildGstr1(
      input({
        invoiceLines: [
          line('999721', 500, 100_000, 5_000),
          line('999721', 500, 20_000, 1_001),
          line('999723', 500, 50_000, 2_500),
        ],
        creditNoteLines: [line('999721', 500, 10_000, 500)],
        invoiceNumbers: ['RS/2627/000101', 'RS/2627/000102', 'RS/2627/000103'],
        creditNoteNumbers: ['RS/CN2627/0004'],
      }),
    )
    const summary = buildGstr3b(gstr1)
    expect(summary).toMatchObject({ gstin: '29CHCPR8550F1ZZ', month: '2026-11', fp: '112026' })
    expect(summary.invoiced).toEqual({ taxablePaise: 170_000, cgstPaise: 4_250, sgstPaise: 4_251 })
    expect(summary.credited).toEqual({ taxablePaise: 10_000, cgstPaise: 250, sgstPaise: 250 })
    expect(summary.outward).toEqual({
      taxablePaise: 160_000,
      cgstPaise: 4_000,
      sgstPaise: 4_001,
      igstPaise: 0,
      cessPaise: 0,
    })
    expect(summary.payablePaise).toBe(8_001)
    expect(summary.negative).toBe(false)
    // The net figures equal Table 7 of the GSTR-1 for the same month.
    const table7 = gstr1.b2cs.reduce((sum, row) => sum + row.taxablePaise, 0)
    expect(summary.outward.taxablePaise).toBe(table7)

    const rows = gstr3bRows(summary)
    expect(rows.every((row) => row.length === GSTR3B_CSV_HEADER.length)).toBe(true)
    expect(rows[0]).toEqual([
      '3.1(a)',
      'Outward taxable supplies (other than zero rated, nil rated and exempted)',
      160_000,
      0,
      4_000,
      4_001,
      0,
    ])
  })

  it('flags a month whose credit notes exceed its invoices instead of reporting below zero', () => {
    const summary = buildGstr3b(
      buildGstr1(
        input({
          invoiceLines: [line('999721', 500, 1_000, 50)],
          creditNoteLines: [line('999721', 500, 5_000, 250)],
          invoiceNumbers: ['RS/2627/000201'],
          creditNoteNumbers: ['RS/CN2627/0009'],
        }),
      ),
    )
    expect(summary.negative).toBe(true)
    expect(summary.outward.taxablePaise).toBe(-4_000)
  })

  it('is all zero for a month with no documents', () => {
    const summary = buildGstr3b(buildGstr1(input()))
    expect(summary.outward).toEqual({
      taxablePaise: 0,
      cgstPaise: 0,
      sgstPaise: 0,
      igstPaise: 0,
      cessPaise: 0,
    })
    expect(summary.payablePaise).toBe(0)
    expect(summary.negative).toBe(false)
  })
})

import { describe, expect, it } from 'vitest'
import { buildGstr1, type Gstr1Input, type Gstr1Line } from './gstr1'

const labels = {
  '999721': 'Hair care and barber work',
  '999723': 'Spa, massage and physical wellbeing',
}

const line = (sacCode: string, rateBps: number, taxablePaise: number, gst: number): Gstr1Line => ({
  sacCode,
  rateBps,
  taxablePaise,
  cgstPaise: Math.floor(gst / 2),
  sgstPaise: gst - Math.floor(gst / 2),
})

const input = (overrides: Partial<Gstr1Input> = {}): Gstr1Input => ({
  gstin: '29ABCDE1234F1Z5',
  month: '2026-11',
  invoiceLines: [],
  creditNoteLines: [],
  invoiceNumbers: [],
  creditNoteNumbers: [],
  sacLabels: labels,
  ...overrides,
})

describe('buildGstr1', () => {
  it('nets credit notes into Tables 7 and 12 and lays them out as GSTR-1 JSON', () => {
    const gstr1 = buildGstr1(
      input({
        invoiceLines: [
          line('999721', 500, 100_000, 5_000),
          line('999721', 500, 20_000, 1_000),
          line('999723', 1_800, 50_000, 9_000),
        ],
        creditNoteLines: [line('999721', 500, 10_000, 500)],
        invoiceNumbers: ['RS/2627/000101', 'RS/2627/000102', 'RS/2627/000103'],
        creditNoteNumbers: ['RS/CN2627/0004'],
      }),
    )
    expect(gstr1.fp).toBe('112026')
    expect(gstr1.pos).toBe('29')
    expect(gstr1.problems).toEqual([])
    expect(
      gstr1.b2cs.map(({ rateBps, taxablePaise, cgstPaise, sgstPaise }) => [
        rateBps,
        taxablePaise,
        cgstPaise,
        sgstPaise,
      ]),
    ).toEqual([
      [500, 110_000, 2_750, 2_750],
      [1_800, 50_000, 4_500, 4_500],
    ])
    expect(gstr1.b2cs[0]?.credited).toEqual({
      taxablePaise: 10_000,
      cgstPaise: 250,
      sgstPaise: 250,
    })
    expect(gstr1.json.b2cs[0]).toEqual({
      sply_ty: 'INTRA',
      pos: '29',
      typ: 'OE',
      rt: 5,
      txval: 1100,
      iamt: 0,
      camt: 27.5,
      samt: 27.5,
      csamt: 0,
    })
    expect(gstr1.json.hsn.hsn_b2b).toEqual([])
    expect(gstr1.json.hsn.hsn_b2c).toEqual([
      {
        num: 1,
        hsn_sc: '999721',
        desc: 'Hair care and barber work',
        uqc: 'NA',
        qty: 0,
        rt: 5,
        txval: 1100,
        iamt: 0,
        camt: 27.5,
        samt: 27.5,
        csamt: 0,
      },
      {
        num: 2,
        hsn_sc: '999723',
        desc: 'Spa, massage and physical wellbeing',
        uqc: 'NA',
        qty: 0,
        rt: 18,
        txval: 500,
        iamt: 0,
        camt: 45,
        samt: 45,
        csamt: 0,
      },
    ])
    expect(gstr1.json.doc_issue.doc_det).toEqual([
      {
        doc_num: 1,
        docs: [
          {
            num: 1,
            from: 'RS/2627/000101',
            to: 'RS/2627/000103',
            totnum: 3,
            cancel: 0,
            net_issue: 3,
          },
        ],
      },
      {
        doc_num: 5,
        docs: [
          {
            num: 1,
            from: 'RS/CN2627/0004',
            to: 'RS/CN2627/0004',
            totnum: 1,
            cancel: 0,
            net_issue: 1,
          },
        ],
      },
    ])
  })

  it('keeps every series of the GSTIN apart and reports gaps and unknown numbers', () => {
    const gstr1 = buildGstr1(
      input({
        invoiceNumbers: [
          'RS/2627/000001',
          'RS/2627/000004',
          'MH/2627/000010',
          'INV-1-2627-92921',
          'RS/2627/000001',
        ],
        creditNoteNumbers: ['RS/CN2627/0001', 'RS/CN2627/0002'],
      }),
    )
    expect(
      gstr1.series.map(({ kind, series, from, to, count, missing }) => [
        kind,
        series,
        from,
        to,
        count,
        missing,
      ]),
    ).toEqual([
      ['invoice', 'MH/2627', 'MH/2627/000010', 'MH/2627/000010', 1, 0],
      ['invoice', 'RS/2627', 'RS/2627/000001', 'RS/2627/000004', 2, 2],
      ['credit_note', 'RS/CN2627', 'RS/CN2627/0001', 'RS/CN2627/0002', 2, 0],
    ])
    expect(gstr1.problems).toEqual([
      { kind: 'unrecognised_number', document: 'invoice', number: 'INV-1-2627-92921' },
      { kind: 'gap', document: 'invoice', series: 'RS/2627', missing: 2 },
    ])
    expect(gstr1.json.doc_issue.doc_det[0]?.docs.map((doc) => doc.num)).toEqual([1, 2])
  })

  it('flags a rate whose credit notes exceed its invoices instead of hiding it', () => {
    const gstr1 = buildGstr1(
      input({
        invoiceLines: [line('999721', 500, 1_000, 50)],
        creditNoteLines: [line('999721', 500, 3_000, 150)],
      }),
    )
    expect(gstr1.b2cs[0]?.taxablePaise).toBe(-2_000)
    expect(gstr1.problems).toEqual([
      { kind: 'negative', table: 'b2cs', rateBps: 500, sacCode: null },
      { kind: 'negative', table: 'hsn', rateBps: 500, sacCode: '999721' },
    ])
  })

  it('leaves out ₹0 lines and flags a nil-rated supply', () => {
    const empty = buildGstr1(
      input({ invoiceLines: [line('999722', 0, 0, 0), line('999721', 500, 1_000, 50)] }),
    )
    expect(empty.b2cs.map((row) => row.rateBps)).toEqual([500])
    expect(empty.hsn.map((row) => row.sacCode)).toEqual(['999721'])
    expect(empty.problems).toEqual([])
    const nil = buildGstr1(input({ invoiceLines: [line('999722', 0, 1_000, 0)] }))
    expect(nil.problems).toEqual([{ kind: 'nil_rated' }])
  })

  it('has empty tables for a month without documents', () => {
    const gstr1 = buildGstr1(input())
    expect(gstr1.json).toEqual({
      gstin: '29ABCDE1234F1Z5',
      fp: '112026',
      b2cs: [],
      hsn: { hsn_b2b: [], hsn_b2c: [] },
      doc_issue: { doc_det: [] },
    })
  })

  it('refuses amounts that are not integer paise, and malformed scopes', () => {
    expect(() => buildGstr1(input({ invoiceLines: [line('999721', 500, 10.5, 1)] }))).toThrow(
      RangeError,
    )
    expect(() => buildGstr1(input({ creditNoteLines: [line('999721', 500, -1, 0)] }))).toThrow(
      RangeError,
    )
    expect(() => buildGstr1(input({ gstin: 'ABC' }))).toThrow(RangeError)
    expect(() => buildGstr1(input({ month: '2026-13' }))).toThrow(RangeError)
  })
})

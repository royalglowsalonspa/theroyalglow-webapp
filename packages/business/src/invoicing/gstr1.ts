/************************************************************
 * Module Name  : invoicing/gstr1
 * Scope        : Business Logic — one GSTIN's monthly GSTR-1 (pure, no I/O)
 *
 * Description  : Builds Tables 7 (B2C small), 12 (HSN/SAC summary, B2C) and
 *                13 (documents issued) of GSTR-1 from the stored line tax of
 *                a month's invoices and credit notes, and lays them out as
 *                the GSTR-1 JSON the GST offline tool imports. A salon's
 *                customers are unregistered and served where the branch is,
 *                so every supply is intra-state B2C small, taxed as CGST and
 *                SGST, with the GSTIN's state as the place of supply. Credit
 *                notes are netted in the month they were issued (CGST Act
 *                s.34(2)): B2C small supplies report credit notes inside
 *                Tables 7 and 12, which therefore carry net values.
 *
 * Responsibilities :
 * - buildGstr1(input) → the tables in paise, the JSON, and the problems that
 *   keep the month from being filed as it stands (negative net values,
 *   numbers outside a known series, gaps in a series)
 *
 * Notes        : Amounts stay integer paise until the JSON, where each is
 *                divided by 100 exactly once (rupees with two decimals).
 *                Which invoices and credit notes belong in the month, and
 *                whether they are complete, is decided by the caller.
 ************************************************************/

export type Gstr1Line = {
  sacCode: string
  rateBps: number
  taxablePaise: number
  cgstPaise: number
  sgstPaise: number
}

export type Gstr1Input = {
  /** The registration filing the return. */
  gstin: string
  /** The IST month, 'YYYY-MM'. */
  month: string
  /** Lines of the month's reviewed, paid service and membership-purchase invoices. */
  invoiceLines: readonly Gstr1Line[]
  /** Lines of the month's reviewed credit notes. */
  creditNoteLines: readonly Gstr1Line[]
  /** Every invoice numbered under the GSTIN in the month, ₹0 usage records included. */
  invoiceNumbers: readonly string[]
  /** Every credit note numbered under the GSTIN in the month. */
  creditNoteNumbers: readonly string[]
  /** SAC code → description, for Table 12. */
  sacLabels: Readonly<Record<string, string>>
}

export type Gstr1Amounts = { taxablePaise: number; cgstPaise: number; sgstPaise: number }

/** A Table 7 row: one tax rate, net of credit notes. */
export type Gstr1RateRow = Gstr1Amounts & {
  rateBps: number
  invoiced: Gstr1Amounts
  credited: Gstr1Amounts
}

/** A Table 12 row: one SAC code at one rate, net of credit notes. */
export type Gstr1SacRow = Gstr1RateRow & { sacCode: string; description: string }

/** A Table 13 row: one numbering series of the month. */
export type Gstr1Series = {
  kind: 'invoice' | 'credit_note'
  /** The series, e.g. "RS/2627" or "RS/CN2627". */
  series: string
  from: string
  to: string
  count: number
  /** Numbers between `from` and `to` that aren't in the month's documents. */
  missing: number
}

export type Gstr1Problem =
  | { kind: 'negative'; table: 'b2cs' | 'hsn'; rateBps: number; sacCode: string | null }
  | { kind: 'nil_rated' }
  | { kind: 'unrecognised_number'; document: 'invoice' | 'credit_note'; number: string }
  | { kind: 'gap'; document: 'invoice' | 'credit_note'; series: string; missing: number }

type Rupees = number

export type Gstr1Json = {
  gstin: string
  fp: string
  b2cs: {
    sply_ty: 'INTRA'
    pos: string
    typ: 'OE'
    rt: number
    txval: Rupees
    iamt: Rupees
    camt: Rupees
    samt: Rupees
    csamt: Rupees
  }[]
  hsn: {
    hsn_b2b: never[]
    hsn_b2c: {
      num: number
      hsn_sc: string
      desc: string
      uqc: 'NA'
      qty: 0
      rt: number
      txval: Rupees
      iamt: Rupees
      camt: Rupees
      samt: Rupees
      csamt: Rupees
    }[]
  }
  doc_issue: {
    doc_det: {
      doc_num: 1 | 5
      docs: {
        num: number
        from: string
        to: string
        totnum: number
        cancel: 0
        net_issue: number
      }[]
    }[]
  }
}

export type Gstr1 = {
  gstin: string
  month: string
  /** The return period, 'MMYYYY'. */
  fp: string
  /** The place of supply: the GSTIN's state code. */
  pos: string
  b2cs: Gstr1RateRow[]
  hsn: Gstr1SacRow[]
  series: Gstr1Series[]
  problems: Gstr1Problem[]
  json: Gstr1Json
}

// Branch prefix (multi-branch R6.6: a capital letter, then up to three
// capitals or digits), the financial year, the sequence.
const INVOICE_NUMBER = /^([A-Z][A-Z0-9]{0,3})\/(\d{4})\/(\d{6,})$/
const CREDIT_NOTE_NUMBER = /^([A-Z][A-Z0-9]{0,3})\/CN(\d{4})\/(\d{4,})$/

const zero = (): Gstr1Amounts => ({ taxablePaise: 0, cgstPaise: 0, sgstPaise: 0 })

function add(target: Gstr1Amounts, line: Gstr1Amounts, sign: 1 | -1) {
  target.taxablePaise += sign * line.taxablePaise
  target.cgstPaise += sign * line.cgstPaise
  target.sgstPaise += sign * line.sgstPaise
}

function assertLine(line: Gstr1Line) {
  for (const value of [line.rateBps, line.taxablePaise, line.cgstPaise, line.sgstPaise]) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError('GSTR-1 lines carry non-negative integer paise and basis points')
    }
  }
}

function netRows<Key extends string>(
  invoiceLines: readonly Gstr1Line[],
  creditNoteLines: readonly Gstr1Line[],
  keyOf: (line: Gstr1Line) => Key,
) {
  const rows = new Map<Key, { line: Gstr1Line; invoiced: Gstr1Amounts; credited: Gstr1Amounts }>()
  for (const [lines, sign] of [
    [invoiceLines, 1],
    [creditNoteLines, -1],
  ] as const) {
    for (const line of lines) {
      assertLine(line)
      const key = keyOf(line)
      const row = rows.get(key) ?? { line, invoiced: zero(), credited: zero() }
      add(sign === 1 ? row.invoiced : row.credited, line, 1)
      rows.set(key, row)
    }
  }
  const isZero = (amounts: Gstr1Amounts) =>
    amounts.taxablePaise === 0 && amounts.cgstPaise === 0 && amounts.sgstPaise === 0
  // A ₹0 line (a membership session inside an invoice) supplies nothing to report.
  return [...rows.values()]
    .filter(({ invoiced, credited }) => !(isZero(invoiced) && isZero(credited)))
    .map(({ line, invoiced, credited }) => {
      const net = zero()
      add(net, invoiced, 1)
      add(net, credited, -1)
      return { line, invoiced, credited, net }
    })
}

function readSeries(
  kind: 'invoice' | 'credit_note',
  numbers: readonly string[],
  problems: Gstr1Problem[],
): Gstr1Series[] {
  const pattern = kind === 'invoice' ? INVOICE_NUMBER : CREDIT_NOTE_NUMBER
  const series = new Map<string, { sequences: Map<number, string> }>()
  for (const number of new Set(numbers)) {
    const match = pattern.exec(number)
    const sequence = match ? Number(match[3]) : Number.NaN
    if (!match || !Number.isSafeInteger(sequence) || sequence < 1) {
      problems.push({ kind: 'unrecognised_number', document: kind, number })
      continue
    }
    const name = kind === 'invoice' ? `${match[1]}/${match[2]}` : `${match[1]}/CN${match[2]}`
    const entry = series.get(name) ?? { sequences: new Map() }
    entry.sequences.set(sequence, number)
    series.set(name, entry)
  }
  return [...series.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, { sequences }]) => {
      const ordered = [...sequences.keys()].sort((a, b) => a - b)
      const first = ordered[0] ?? 0
      const last = ordered.at(-1) ?? 0
      const missing = last - first + 1 - ordered.length
      if (missing > 0) problems.push({ kind: 'gap', document: kind, series: name, missing })
      return {
        kind,
        series: name,
        from: sequences.get(first) ?? '',
        to: sequences.get(last) ?? '',
        count: ordered.length,
        missing,
      }
    })
}

const rupees = (paise: number): Rupees => paise / 100
const percent = (bps: number) => bps / 100

/** One GSTIN's GSTR-1 for a month, from its stored line tax. */
export function buildGstr1(input: Gstr1Input): Gstr1 {
  const { gstin, month } = input
  if (!/^\d{2}[0-9A-Z]{13}$/.test(gstin)) throw new RangeError('A 15-character GSTIN is required')
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new RangeError('A YYYY-MM month is required')
  const pos = gstin.slice(0, 2)
  const fp = `${month.slice(5, 7)}${month.slice(0, 4)}`
  const problems: Gstr1Problem[] = []

  const b2cs = netRows(input.invoiceLines, input.creditNoteLines, (line) => `${line.rateBps}`)
    .map(({ line, invoiced, credited, net }) => ({
      rateBps: line.rateBps,
      ...net,
      invoiced,
      credited,
    }))
    .sort((a, b) => a.rateBps - b.rateBps)
  const hsn = netRows(
    input.invoiceLines,
    input.creditNoteLines,
    (line) => `${line.sacCode}:${line.rateBps}`,
  )
    .map(({ line, invoiced, credited, net }) => ({
      sacCode: line.sacCode,
      description: input.sacLabels[line.sacCode] ?? 'Beauty and wellness services',
      rateBps: line.rateBps,
      ...net,
      invoiced,
      credited,
    }))
    .sort((a, b) => a.sacCode.localeCompare(b.sacCode) || a.rateBps - b.rateBps)
  for (const row of b2cs) {
    // Nil-rated supplies belong in Table 8, which this return doesn't prepare.
    if (row.rateBps === 0) problems.push({ kind: 'nil_rated' })
    if (row.taxablePaise < 0 || row.cgstPaise < 0 || row.sgstPaise < 0) {
      problems.push({ kind: 'negative', table: 'b2cs', rateBps: row.rateBps, sacCode: null })
    }
  }
  for (const row of hsn) {
    if (row.taxablePaise < 0 || row.cgstPaise < 0 || row.sgstPaise < 0) {
      problems.push({ kind: 'negative', table: 'hsn', rateBps: row.rateBps, sacCode: row.sacCode })
    }
  }
  const series = [
    ...readSeries('invoice', input.invoiceNumbers, problems),
    ...readSeries('credit_note', input.creditNoteNumbers, problems),
  ]

  const docs = (kind: Gstr1Series['kind']) =>
    series
      .filter((row) => row.kind === kind)
      .map((row, index) => ({
        num: index + 1,
        from: row.from,
        to: row.to,
        totnum: row.count,
        cancel: 0 as const,
        net_issue: row.count,
      }))
  const json: Gstr1Json = {
    gstin,
    fp,
    b2cs: b2cs.map((row) => ({
      sply_ty: 'INTRA',
      pos,
      typ: 'OE',
      rt: percent(row.rateBps),
      txval: rupees(row.taxablePaise),
      iamt: 0,
      camt: rupees(row.cgstPaise),
      samt: rupees(row.sgstPaise),
      csamt: 0,
    })),
    hsn: {
      hsn_b2b: [],
      hsn_b2c: hsn.map((row, index) => ({
        num: index + 1,
        hsn_sc: row.sacCode,
        desc: row.description,
        uqc: 'NA',
        qty: 0,
        rt: percent(row.rateBps),
        txval: rupees(row.taxablePaise),
        iamt: 0,
        camt: rupees(row.cgstPaise),
        samt: rupees(row.sgstPaise),
        csamt: 0,
      })),
    },
    doc_issue: { doc_det: [] },
  }
  // Table 13 document types: 1 invoices for outward supply, 5 credit notes.
  const invoiceDocs = docs('invoice')
  if (invoiceDocs.length) json.doc_issue.doc_det.push({ doc_num: 1, docs: invoiceDocs })
  const creditDocs = docs('credit_note')
  if (creditDocs.length) json.doc_issue.doc_det.push({ doc_num: 5, docs: creditDocs })
  return { gstin, month, fp, pos, b2cs, hsn, series, problems, json }
}

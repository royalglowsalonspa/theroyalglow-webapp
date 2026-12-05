import { istMonthBounds, istToday } from '@rgss/business'
import { snapshotHash } from './contracts'
import { csvCell, csvFile } from './register-csv'

/**
 * Credit notes by the month they were issued (CGST Act s.34(2): declared in
 * the return of the month of issue). The GST review nets them from that
 * month's invoices; the CSV gives the CA one row per credited line.
 */

const MAX_ROWS = 5000

type ReviewStatus = 'reviewed' | 'provisional'

export type CreditNoteLineRow = {
  creditNoteId: string
  number: string
  branchId: string
  issuedAt: string
  invoiceNumber: string
  invoiceIssuedAt: string
  reason: string
  reviewStatus: ReviewStatus
  gstin: string | null
  lineNumber: number
  description: string
  sacCode: string | null
  rateBps: number
  amountPaise: number
  taxablePaise: number
  cgstPaise: number
  sgstPaise: number
}

type Amounts = { taxablePaise: number; cgstPaise: number; sgstPaise: number; gstPaise: number }

export type CreditNoteBucket = Amounts & { creditNoteCount: number; amountPaise: number }

export type CreditNoteGroup = Amounts & {
  branchId: string
  gstin: string | null
  reviewStatus: ReviewStatus
  sacCode: string | null
  rateBps: number
  lineCount: number
}

export type CreditNoteSummary = {
  creditNoteCount: number
  reviewed: CreditNoteBucket
  provisional: CreditNoteBucket
  groups: CreditNoteGroup[]
}

/** The month's credited lines the reader may see (one branch, or all theirs). */
export function creditNoteLinesStatement(
  db: D1Database,
  email: string,
  month: string,
  branch?: string,
) {
  const [start, end] = istMonthBounds(month)
  return db
    .prepare(`
      SELECT cn.id AS creditNoteId, cn.credit_note_number AS number, cn.branch_id AS branchId,
        cn.issued_at AS issuedAt, i.invoice_number AS invoiceNumber, i.issued_at AS invoiceIssuedAt,
        cn.reason, cn.tax_review_status AS reviewStatus, f.issuer_gstin AS gstin,
        l.line_number AS lineNumber, l.description, l.sac_code AS sacCode, l.rate_bps AS rateBps,
        l.amount_paise AS amountPaise, l.taxable_value_paise AS taxablePaise,
        l.cgst_paise AS cgstPaise, l.sgst_paise AS sgstPaise
      FROM invoice_effective_grant g
      JOIN issued_credit_note cn ON cn.branch_id = g.branch_id
        AND rtrim(cn.issued_at, 'Z') >= ?2 AND rtrim(cn.issued_at, 'Z') < ?3
      JOIN issued_invoice i ON i.id = cn.invoice_id
      JOIN credit_note_line_fact l ON l.credit_note_id = cn.id
      LEFT JOIN invoice_register_fact f ON f.invoice_id = cn.invoice_id
      WHERE g.email = ?1 AND g.role IN ('owner', 'manager', 'accountant')
        ${branch ? 'AND g.branch_id = ?5' : ''}
      ORDER BY rtrim(cn.issued_at, 'Z'), cn.id, l.line_number LIMIT ?4
    `)
    .bind(
      email,
      start.toISOString().slice(0, 16),
      end.toISOString().slice(0, 16),
      MAX_ROWS + 1,
      ...(branch ? [branch] : []),
    )
}

const empty = (): CreditNoteBucket => ({
  creditNoteCount: 0,
  amountPaise: 0,
  taxablePaise: 0,
  cgstPaise: 0,
  sgstPaise: 0,
  gstPaise: 0,
})

export function summarizeCreditNotes(rows: readonly CreditNoteLineRow[]): CreditNoteSummary {
  const buckets = { reviewed: empty(), provisional: empty() }
  const groups = new Map<string, CreditNoteGroup>()
  const counted = new Set<string>()
  for (const row of rows) {
    const bucket = buckets[row.reviewStatus]
    if (!counted.has(row.creditNoteId)) {
      counted.add(row.creditNoteId)
      bucket.creditNoteCount += 1
    }
    const gst = row.cgstPaise + row.sgstPaise
    bucket.amountPaise += row.amountPaise
    bucket.taxablePaise += row.taxablePaise
    bucket.cgstPaise += row.cgstPaise
    bucket.sgstPaise += row.sgstPaise
    bucket.gstPaise += gst
    const key = JSON.stringify([
      row.branchId,
      row.gstin,
      row.reviewStatus,
      row.sacCode,
      row.rateBps,
    ])
    const group = groups.get(key) ?? {
      branchId: row.branchId,
      gstin: row.gstin,
      reviewStatus: row.reviewStatus,
      sacCode: row.sacCode,
      rateBps: row.rateBps,
      lineCount: 0,
      taxablePaise: 0,
      cgstPaise: 0,
      sgstPaise: 0,
      gstPaise: 0,
    }
    group.lineCount += 1
    group.taxablePaise += row.taxablePaise
    group.cgstPaise += row.cgstPaise
    group.sgstPaise += row.sgstPaise
    group.gstPaise += gst
    groups.set(key, group)
  }
  return { creditNoteCount: counted.size, ...buckets, groups: [...groups.values()] }
}

export async function readCreditNoteSummary(
  db: D1Database,
  email: string,
  month: string,
  branch?: string,
): Promise<CreditNoteSummary | Response> {
  const { results } = await creditNoteLinesStatement(
    db,
    email,
    month,
    branch,
  ).all<CreditNoteLineRow>()
  if (results.length > MAX_ROWS) return tooMany()
  return summarizeCreditNotes(results)
}

const tooMany = () =>
  new Response('This selection exceeds the 5,000-line credit note limit.', { status: 422 })

const columns = [
  'credit_note_id',
  'credit_note_number',
  'branch_id',
  'issuer_gstin',
  'issued_at_utc',
  'issue_date_ist',
  'original_invoice_number',
  'original_invoice_date_ist',
  'reason',
  'tax_review_status',
  'line_number',
  'description',
  'sac_code',
  'rate_bps',
  'amount_paise',
  'taxable_value_paise',
  'cgst_paise',
  'sgst_paise',
  'gst_paise',
] as const

export type CreditNoteRegister = {
  file: string
  summary: CreditNoteSummary
  lineCount: number
  /** Credited amount, GST included. */
  totalPaise: number
  branches: string[]
}

/** One row per credited line, for the CA's GSTR-1 working and the close package. */
export function renderCreditNoteRegister(
  results: readonly CreditNoteLineRow[],
): CreditNoteRegister | Response {
  if (results.length > MAX_ROWS) return tooMany()
  const rows = results.map((row) =>
    [
      row.creditNoteId,
      row.number,
      row.branchId,
      row.gstin,
      row.issuedAt,
      istToday(new Date(row.issuedAt)),
      row.invoiceNumber,
      istToday(new Date(row.invoiceIssuedAt)),
      row.reason,
      row.reviewStatus,
      row.lineNumber,
      row.description,
      row.sacCode,
      row.rateBps,
      row.amountPaise,
      row.taxablePaise,
      row.cgstPaise,
      row.sgstPaise,
      row.cgstPaise + row.sgstPaise,
    ]
      .map(csvCell)
      .join(','),
  )
  const summary = summarizeCreditNotes(results)
  return {
    file: csvFile([columns.join(','), ...rows]),
    summary,
    lineCount: results.length,
    totalPaise: summary.reviewed.amountPaise + summary.provisional.amountPaise,
    branches: [...new Set(results.map((row) => row.branchId))].sort(),
  }
}

const EXPORT_SCHEMA_VERSION = 1

/**
 * The CA's credit-note register download. Recorded, with the hash of the exact
 * file, only while the reader still holds every exported branch (D1 0036).
 */
export async function creditNoteRegisterCsv(
  db: D1Database,
  source: string,
  email: string,
  month: string,
  branch?: string,
): Promise<Response> {
  const { results } = await creditNoteLinesStatement(
    db,
    email,
    month,
    branch,
  ).all<CreditNoteLineRow>()
  const report = renderCreditNoteRegister(results)
  if (report instanceof Response) return report
  const audit = await db
    .prepare(`
      INSERT INTO invoice_report_export (id, actor_email, source, report_kind, month, branch_id,
        generated_at, document_count, row_count, total_paise, content_sha256, schema_version)
      SELECT ?1, ?2, ?3, 'credit_note', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11
      WHERE EXISTS (SELECT 1 FROM invoice_effective_grant WHERE email = ?2
          AND role IN ('owner', 'manager', 'accountant'))
        AND NOT EXISTS (SELECT 1 FROM json_each(?12) exported
          WHERE NOT EXISTS (SELECT 1 FROM invoice_effective_grant g
            WHERE g.email = ?2 AND g.branch_id = exported.value
              AND g.role IN ('owner', 'manager', 'accountant')))
    `)
    .bind(
      crypto.randomUUID(),
      email,
      source,
      month,
      branch ?? null,
      Date.now(),
      report.summary.creditNoteCount,
      report.lineCount,
      report.totalPaise,
      await snapshotHash(report.file),
      EXPORT_SCHEMA_VERSION,
      JSON.stringify(branch ? [branch] : report.branches),
    )
    .run()
  if (!audit.meta.changes) return new Response(null, { status: branch ? 404 : 403 })
  return new Response(report.file, {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="credit-notes-${month}${branch ? `-${branch}` : ''}.csv"`,
      'cache-control': 'private, no-store',
    },
  })
}

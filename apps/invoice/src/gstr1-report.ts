import { buildGstr1, type Gstr1, type Gstr1Line, istMonthBounds } from '@rgss/business'
import { SAC_CODE_LABELS } from '@rgss/types'
import { type CreditNoteLineRow, creditNoteLinesStatement } from './credit-note-register'
import type { InvoiceEnv } from './env'
import { type GstRow, gstSummaryStatement, summarizeGstRows } from './gst-summary'
import { readSourceCoverage } from './source-coverage'

/**
 * One GSTIN's GSTR-1 for an ended IST month, from the portal's stored
 * documents (finance-platform Phase 4). The tables come from @rgss/business
 * `buildGstr1`; this module decides what goes in and whether it is complete
 * enough to file. A return covers every branch that issued under the GSTIN
 * in the month, so the reader must hold every one of them.
 */

export type Gstr1Blocker =
  | { kind: 'provisional'; invoices: number; creditNotes: number }
  | { kind: 'exceptions'; branchId: string; count: number }
  | { kind: 'coverage'; branchId: string; detail: string }
  | { kind: 'credit_note_pending'; count: number }

export type Gstr1Report = {
  gstr1: Gstr1
  branches: string[]
  invoiceCount: number
  usageCount: number
  creditNoteCount: number
  blockers: Gstr1Blocker[]
  /** Whether the JSON may be downloaded: nothing blocks it and the tables are clean. */
  fileable: boolean
}

const readerRoles = "('owner', 'manager', 'accountant')"
const MAX_CREDIT_NOTE_ROWS = 5000

async function gstinBranches(db: D1Database, gstin: string, month: string) {
  const [start, end] = istMonthBounds(month)
  const { results } = await db
    .prepare(`
      SELECT i.branch_id AS branchId FROM issued_invoice i
        JOIN invoice_register_fact f ON f.invoice_id = i.id
       WHERE f.issuer_gstin = ?1 AND rtrim(i.issued_at, 'Z') >= ?2 AND rtrim(i.issued_at, 'Z') < ?3
      UNION
      SELECT cn.branch_id FROM issued_credit_note cn
        JOIN invoice_register_fact f ON f.invoice_id = cn.invoice_id
       WHERE f.issuer_gstin = ?1 AND rtrim(cn.issued_at, 'Z') >= ?2 AND rtrim(cn.issued_at, 'Z') < ?3
      ORDER BY branchId
    `)
    .bind(gstin, start.toISOString().slice(0, 16), end.toISOString().slice(0, 16))
    .all<{ branchId: string }>()
  return results.map((row) => row.branchId)
}

/** Readable branches of the reader (owner, manager or CA). */
async function readableBranches(db: D1Database, email: string) {
  const { results } = await db
    .prepare(`SELECT branch_id AS branchId FROM invoice_effective_grant
      WHERE email = ? AND role IN ${readerRoles}`)
    .bind(email)
    .all<{ branchId: string }>()
  return new Set(results.map((row) => row.branchId))
}

/**
 * The GSTIN's return, `null` when the reader holds no branch, or a Response
 * when a branch is out of the reader's reach or a branch month is too large.
 */
export async function readGstr1(
  env: InvoiceEnv,
  email: string,
  gstin: string,
  month: string,
): Promise<Gstr1Report | Response | null> {
  const db = env.DB
  const [branches, readable] = await Promise.all([
    gstinBranches(db, gstin, month),
    readableBranches(db, email),
  ])
  if (!readable.size) return null
  if (branches.some((branch) => !readable.has(branch))) {
    return new Response(
      'Some invoices or credit notes under this GSTIN are at branches you are not assigned to. Ask the Owner for access to every branch of the registration.',
      { status: 403 },
    )
  }

  const [, end] = istMonthBounds(month)
  const invoiceLines: Gstr1Line[] = []
  const creditNoteLines: Gstr1Line[] = []
  const invoiceNumbers: string[] = []
  const creditNoteNumbers: string[] = []
  const blockers: Gstr1Blocker[] = []
  let invoiceCount = 0
  let usageCount = 0
  let provisionalInvoices = 0
  let provisionalCredits = 0
  const creditNotes = new Set<string>()

  for (const branch of branches) {
    const [taxRows, creditRows] = await db.batch<GstRow | CreditNoteLineRow>([
      gstSummaryStatement(db, email, month, branch),
      creditNoteLinesStatement(db, email, month, branch),
    ])
    const rows = (taxRows?.results ?? []) as GstRow[]
    // The branch month's size limits apply before anything is filtered out.
    const whole = summarizeGstRows(rows, 0)
    if (whole instanceof Response) return whole
    if ((creditRows?.results.length ?? 0) > MAX_CREDIT_NOTE_ROWS) {
      return new Response('A branch month exceeds the 5,000-line credit note limit.', {
        status: 422,
      })
    }
    // The branch's invoices under this GSTIN, and any whose GSTIN wasn't saved
    // (they can't be placed in a return, so they block it as exceptions).
    const mine = rows.filter((row) => row.gstin === gstin || row.gstin === null)
    const summary = summarizeGstRows(mine, Number.POSITIVE_INFINITY)
    if (summary instanceof Response) return summary
    invoiceCount += summary.invoiceCount
    usageCount += summary.usageCount
    provisionalInvoices += summary.provisional.invoiceCount
    if (summary.exceptionCount) {
      blockers.push({ kind: 'exceptions', branchId: branch, count: summary.exceptionCount })
    }
    for (const group of summary.groups) {
      if (group.reviewStatus !== 'reviewed') continue
      const { sacCode, rateBps, taxablePaise, cgstPaise, sgstPaise } = group
      invoiceLines.push({ sacCode, rateBps, taxablePaise, cgstPaise, sgstPaise })
    }
    for (const number of new Set(mine.map((row) => row.number))) invoiceNumbers.push(number)

    for (const row of (creditRows?.results ?? []) as CreditNoteLineRow[]) {
      if (row.gstin !== gstin) continue
      if (!creditNotes.has(row.creditNoteId)) {
        creditNotes.add(row.creditNoteId)
        creditNoteNumbers.push(row.number)
        if (row.reviewStatus !== 'reviewed') provisionalCredits++
      }
      if (row.reviewStatus !== 'reviewed') continue
      creditNoteLines.push({
        sacCode: row.sacCode ?? '',
        rateBps: row.rateBps,
        taxablePaise: row.taxablePaise,
        cgstPaise: row.cgstPaise,
        sgstPaise: row.sgstPaise,
      })
    }

    // Every invoice Admin issued for the branch month must have reached the portal.
    const portal = new Map(rows.map((row) => [row.invoiceId, row.totalPaise]))
    const portalTotal = [...portal.values()].reduce((total, paise) => total + paise, 0)
    const coverage = await readSourceCoverage(env, branch, month)
    const detail = !coverage
      ? 'No billing source check from Admin covers this month yet.'
      : Date.parse(coverage.observedAt) < end.getTime()
        ? 'The latest billing source check was taken before the month ended.'
        : coverage.pendingCount + coverage.failedCount + coverage.uncapturedCount > 0
          ? 'Admin reports invoices of the month that haven’t reached the portal.'
          : coverage.invoiceCount !== portal.size || coverage.totalPaise !== portalTotal
            ? `Admin counts ${coverage.invoiceCount} invoices of the month; the portal has ${portal.size}.`
            : null
    if (detail) blockers.push({ kind: 'coverage', branchId: branch, detail })
  }
  if (provisionalInvoices || provisionalCredits) {
    blockers.push({
      kind: 'provisional',
      invoices: provisionalInvoices,
      creditNotes: provisionalCredits,
    })
  }
  if (branches.length) {
    // A credit note asked for before the month ended may be dated in it.
    const pending = await db
      .prepare(`SELECT COUNT(*) AS count FROM invoice_credit_note_command c
        JOIN invoice_refund_request r ON r.id = c.request_id
        JOIN issued_invoice i ON i.id = r.invoice_id
        WHERE c.state IN ('queued', 'sending', 'retry') AND c.created_at < ?1
          AND i.branch_id IN (SELECT value FROM json_each(?2))`)
      .bind(end.getTime(), JSON.stringify(branches))
      .first<{ count: number }>()
    if (pending?.count) blockers.push({ kind: 'credit_note_pending', count: pending.count })
  }

  const gstr1 = buildGstr1({
    gstin,
    month,
    invoiceLines,
    creditNoteLines,
    invoiceNumbers,
    creditNoteNumbers,
    sacLabels: SAC_CODE_LABELS,
  })
  return {
    gstr1,
    branches,
    invoiceCount,
    usageCount,
    creditNoteCount: creditNotes.size,
    blockers,
    fileable:
      branches.length > 0 &&
      blockers.length === 0 &&
      gstr1.problems.length === 0 &&
      invoiceLines.every((line) => line.sacCode !== '') &&
      creditNoteLines.every((line) => line.sacCode !== ''),
  }
}

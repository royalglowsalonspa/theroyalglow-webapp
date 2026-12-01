import { istMonthBounds, istToday } from '@rgss/business'
import { invoiceCoverageIdentityText } from '@rgss/types'
import { z } from 'zod'
import { snapshotHash } from './contracts'
import {
  type CreditNoteLineRow,
  creditNoteLinesStatement,
  renderCreditNoteRegister,
} from './credit-note-register'
import type { InvoiceEnv } from './env'
import { type GstRow, gstSummaryStatement, summarizeGstRows } from './gst-summary'
import { readGstinDraftTotals } from './gstin-close-summary'
import { reviewInvoiceNumbering } from './invoice-numbering-review'
import {
  invoiceRegisterStatement,
  type RegisterRow,
  renderInvoiceRegister,
} from './invoice-register-data'
import {
  type LineTaxRow,
  lineTaxRegisterStatement,
  renderLineTaxRegister,
} from './line-tax-register'
import { type DraftSourceCheck, renderMonthlyCloseComparison } from './monthly-close-comparison'
import {
  type CloseRegisterInvoice,
  compareCloseRegisters,
  readCloseRegisterInvoices,
} from './monthly-close-diff'
import { recordMonthlyCloseReview } from './monthly-close-review-store'
import {
  auditMonthlyCloseDownload,
  type MonthlyCloseDraft,
  monthlyCloseBranchRole,
  readMonthlyCloseDraft,
  recordMonthlyCloseDraft,
} from './monthly-close-store'
import { readSourceCoverage } from './source-coverage'

// shortcut: bound draft size for the Worker, split the evidence into files if larger months need it.
const maxPackageBytes = 4 * 1024 * 1024
export const closeDownload = z.enum([
  'package.json',
  'invoice-register.csv',
  'line-tax-register.csv',
  'credit-note-register.csv',
])
export const closeReviewForm = z.strictObject({
  id: z.uuidv4().transform((id) => id.toLowerCase()),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  outcome: z.enum(['reviewed', 'changes_requested']),
  note: z
    .string()
    .transform((value) => value.replace(/\r\n?/g, '\n').trim())
    .pipe(z.string().min(1).max(500))
    .refine((value) => !/\p{Cc}/u.test(value.replaceAll('\n', '').replaceAll('\t', ''))),
})
export type CloseReviewInput = z.infer<typeof closeReviewForm>
type CloseDownload = z.infer<typeof closeDownload>
const frozenFile = z.object({ content: z.string(), sha256: z.hash('sha256') })
const draftFields = {
  status: z.literal('draft'),
  id: z.uuidv4(),
  branch: z.string(),
  month: z.string(),
  source: z.string(),
  capturedAt: z.int().positive(),
  breakdown: z.unknown().optional(),
}
const registers = { 'invoice-register.csv': frozenFile, 'line-tax-register.csv': frozenFile }
// Version 2 also freezes the month's credit notes and counts what it holds,
// which a month close checks (D1 0035). Version 1 drafts stay readable.
const identity = z.discriminatedUnion('schemaVersion', [
  z.object({ schemaVersion: z.literal(1), ...draftFields, files: z.object(registers) }),
  z.object({
    schemaVersion: z.literal(2),
    ...draftFields,
    sourceWatermark: z.object({
      invoiceCount: z.int().nonnegative(),
      creditNoteCount: z.int().nonnegative(),
    }),
    files: z.object({ ...registers, 'credit-note-register.csv': frozenFile }),
  }),
])
type ClosePackage = z.infer<typeof identity>

/** A frozen file of the draft; version 1 drafts have no credit-note register. */
function frozen(pkg: ClosePackage, file: Exclude<CloseDownload, 'package.json'>) {
  if (file === 'credit-note-register.csv') {
    return pkg.schemaVersion === 2 ? pkg.files[file] : null
  }
  return pkg.files[file]
}

function packageUnavailable() {
  return new Response('The saved draft could not be verified. Contact the owner.', { status: 503 })
}

/** Whether the branch's month is closed (SM-8, D1 0035). */
async function isMonthClosed(env: InvoiceEnv, branch: string, month: string) {
  const row = await env.DB.prepare(`SELECT 1 AS closed FROM invoice_month_close_state
    WHERE branch_id = ?1 AND month = ?2 AND state = 'closed'`)
    .bind(branch, month)
    .first()
  return row !== null
}

function monthClosed() {
  return new Response('The month is closed. Reopen it to save a draft or record feedback.', {
    status: 409,
  })
}

async function readEvidence(
  env: InvoiceEnv,
  email: string,
  branch: string,
  month: string,
  mode: 'save' | 'compare',
) {
  const db = env.DB
  const statements = [
    db
      .prepare(`SELECT 1 AS allowed FROM invoice_effective_grant
      WHERE email = ? AND branch_id = ?
        AND role IN ('owner', 'manager', 'accountant') ${mode === 'save' ? "AND role = 'owner'" : ''}`)
      .bind(email, branch),
    invoiceRegisterStatement(db, email, month, branch),
    lineTaxRegisterStatement(db, email, month, branch),
    creditNoteLinesStatement(db, email, month, branch),
    // Counted as the month close counts (D1 0035), in the same read.
    db
      .prepare(`SELECT
        (SELECT COUNT(*) FROM issued_invoice WHERE branch_id = ?1
          AND strftime('%Y-%m', issued_at, '+330 minutes') = ?2) AS invoices,
        (SELECT COUNT(*) FROM issued_credit_note WHERE branch_id = ?1
          AND strftime('%Y-%m', issued_at, '+330 minutes') = ?2) AS creditNotes`)
      .bind(branch, month),
  ]
  if (mode === 'save') statements.push(gstSummaryStatement(db, email, month, branch))
  const [grant, headers, lines, credits, counted, tax] = await db.batch<
    | RegisterRow
    | LineTaxRow
    | CreditNoteLineRow
    | GstRow
    | { allowed: number }
    | { invoices: number; creditNotes: number }
  >(statements)
  if (!grant?.results.length) return new Response(null, { status: mode === 'save' ? 403 : 404 })
  const counts = counted?.results[0]
  if (!headers || !lines || !credits || !counts || !('creditNotes' in counts)) {
    return packageUnavailable()
  }
  const capturedAt = Date.now()
  const register = renderInvoiceRegister(
    headers.results.filter((row) => 'facts_status' in row),
    branch,
  )
  if (register instanceof Response) return register
  const lineTax = renderLineTaxRegister(
    lines.results.filter((row) => 'line_number' in row),
    branch,
  )
  if (lineTax instanceof Response) return lineTax
  const gst = tax && summarizeGstRows(tax.results.filter((row) => 'headerReceivedAt' in row))
  if (gst instanceof Response) return gst
  const creditNotes = renderCreditNoteRegister(
    credits.results.filter((row) => 'creditNoteId' in row),
  )
  if (creditNotes instanceof Response) return creditNotes
  if (
    register.invoiceCount !== lineTax.invoiceCount ||
    (gst && register.invoiceCount !== gst.invoiceCount) ||
    register.invoiceCount !== counts.invoices ||
    creditNotes.summary.creditNoteCount !== counts.creditNotes
  ) {
    return packageUnavailable()
  }
  return { register, lineTax, gst, creditNotes, capturedAt }
}

async function capture(env: InvoiceEnv, email: string, branch: string, month: string, id: string) {
  const evidence = await readEvidence(env, email, branch, month, 'save')
  if (evidence instanceof Response) return evidence
  const { register, lineTax, gst, creditNotes, capturedAt } = evidence
  if (!gst) return packageUnavailable()
  const [start, end] = istMonthBounds(month)
  const [invoiceHash, lineHash, creditHash] = await Promise.all([
    snapshotHash(register.file),
    snapshotHash(lineTax.file),
    snapshotHash(creditNotes.file),
  ])
  const credited = creditNotes.summary
  return JSON.stringify({
    schemaVersion: 2,
    status: 'draft',
    id,
    branch,
    month,
    source: env.BILLING_SOURCE,
    capturedAt,
    scope: {
      timezone: 'Asia/Kolkata',
      startUtc: start.toISOString(),
      endUtcExclusive: end.toISOString(),
    },
    sourceWatermark: {
      invoiceCount: register.invoiceCount,
      lineCount: lineTax.lineCount,
      creditNoteCount: credited.creditNoteCount,
      creditNoteLineCount: creditNotes.lineCount,
      latestReceivedAt: gst.latestReceivedAt,
    },
    breakdown: {
      totalPaise: register.totalPaise,
      missingInvoiceFacts: register.missingFacts,
      incompleteLineCount: lineTax.incompleteLineCount,
      gst,
      // Declared in the month they were issued (CGST Act s.34(2)); net GST is
      // the reviewed invoices' GST less the reviewed credit notes'.
      creditNotes: credited,
      netReviewedGstPaise: gst.reviewed.gstPaise - credited.reviewed.gstPaise,
    },
    coverage: {
      invoices: 'Portal issuance records for this branch. Reconcile source coverage before filing.',
      creditNotes: 'Credit notes Admin issued for this branch, by the month they were issued.',
      gstDetails:
        'The summary caps the group and exception previews. The CSVs contain the full included rows.',
      pending: [
        'GSTIN-wide coverage and invoice-number gap reconciliation',
        'Collections, refund payouts, and adjustments',
        'Supplier and settlement evidence',
        'Filing approval and payment evidence',
      ],
    },
    files: {
      'invoice-register.csv': { sha256: invoiceHash, content: register.file },
      'line-tax-register.csv': { sha256: lineHash, content: lineTax.file },
      'credit-note-register.csv': { sha256: creditHash, content: creditNotes.file },
    },
  })
}

function parsePackage(bytes: ArrayBuffer) {
  try {
    const value: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
    )
    const parsed = identity.safeParse(value)
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

async function readIndexedPackage(env: InvoiceEnv, draft: MonthlyCloseDraft) {
  const object = await env.FILES.get(draft.objectKey)
  if (!object || object.size !== draft.bytes || object.size > maxPackageBytes) return null
  const bytes = await object.arrayBuffer()
  return (await snapshotHash(bytes)) === draft.sha256 ? bytes : null
}

export async function saveMonthlyClose(
  env: InvoiceEnv,
  email: string,
  branch: string,
  month: string,
  id: string,
): Promise<Response> {
  if (month >= istToday().slice(0, 7))
    return new Response('Choose a closed IST month.', { status: 422 })
  if ((await monthlyCloseBranchRole(env, email, branch)) !== 'owner') {
    return new Response(null, { status: 403 })
  }
  const location = `/portal/reports/close?${new URLSearchParams({ month, branch })}`
  const saved = () => new Response(null, { status: 303, headers: { location } })
  const existing = await readMonthlyCloseDraft(env, email, branch, id)
  if (existing) {
    if (existing.month !== month || existing.createdBy !== email)
      return new Response(null, { status: 409 })
    return (await readIndexedPackage(env, existing)) ? saved() : packageUnavailable()
  }
  // Checked before the package is written; D1 0035 refuses the draft anyway.
  if (await isMonthClosed(env, branch, month)) return monthClosed()

  const objectKey = `finance-evidence/monthly-close/${id}.json`
  let object = await env.FILES.get(objectKey)
  if (!object) {
    const body = await capture(env, email, branch, month, id)
    if (body instanceof Response) return body
    const bytes = new TextEncoder().encode(body)
    if (bytes.byteLength > maxPackageBytes) {
      return new Response('This branch month exceeds the 4 MiB draft limit.', { status: 422 })
    }
    if ((await monthlyCloseBranchRole(env, email, branch)) !== 'owner') {
      return new Response(null, { status: 403 })
    }
    await env.FILES.put(objectKey, bytes, {
      onlyIf: { etagDoesNotMatch: '*' },
      httpMetadata: { contentType: 'application/json' },
      customMetadata: { actor: email, sha256: await snapshotHash(bytes) },
    })
    object = await env.FILES.get(objectKey)
  }
  if (!object || object.size > maxPackageBytes) return packageUnavailable()
  if (object.customMetadata?.actor !== email) return new Response(null, { status: 409 })
  const bytes = await object.arrayBuffer()
  const sha256 = await snapshotHash(bytes)
  if (sha256 !== object.customMetadata.sha256) return packageUnavailable()
  const pkg = parsePackage(bytes)
  if (!pkg || pkg.id !== id || pkg.source !== env.BILLING_SOURCE) return packageUnavailable()
  if (pkg.branch !== branch || pkg.month !== month) return new Response(null, { status: 409 })
  // An interrupted D1 write resumes from the original complete R2 object.
  const draft = await recordMonthlyCloseDraft(env, {
    id,
    branchId: branch,
    month,
    capturedAt: pkg.capturedAt,
    createdAt: Math.max(pkg.capturedAt, Date.now()),
    createdBy: email,
    objectKey,
    sha256,
    bytes: object.size,
    invoiceCount: pkg.schemaVersion === 2 ? pkg.sourceWatermark.invoiceCount : null,
    creditNoteCount: pkg.schemaVersion === 2 ? pkg.sourceWatermark.creditNoteCount : null,
  })
  if (draft) return saved()
  const stillOwner = (await monthlyCloseBranchRole(env, email, branch)) === 'owner'
  return new Response(null, { status: stillOwner ? 409 : 403 })
}

async function loadDraftPackage(env: InvoiceEnv, email: string, branch: string, id: string) {
  const draft = await readMonthlyCloseDraft(env, email, branch, id)
  if (!draft) return new Response(null, { status: 404 })
  const bytes = await readIndexedPackage(env, draft)
  if (!bytes) return packageUnavailable()
  const pkg = parsePackage(bytes)
  if (
    !pkg ||
    pkg.id !== id ||
    pkg.branch !== branch ||
    pkg.month !== draft.month ||
    pkg.capturedAt !== draft.capturedAt ||
    pkg.source !== env.BILLING_SOURCE
  ) {
    return packageUnavailable()
  }
  return { draft, bytes, pkg }
}

export async function addMonthlyCloseReview(
  env: InvoiceEnv,
  email: string,
  branch: string,
  id: string,
  input: CloseReviewInput,
): Promise<Response> {
  const role = await monthlyCloseBranchRole(env, email, branch)
  if (!role) return new Response(null, { status: 404 })
  if (role !== 'owner')
    return new Response('Only the branch owner can record feedback.', { status: 403 })
  const archive = await loadDraftPackage(env, email, branch, id)
  if (archive instanceof Response) return archive
  const { draft } = archive
  if (input.sha256 !== draft.sha256)
    return new Response('Open this draft again before submitting.', { status: 409 })
  if (await isMonthClosed(env, branch, draft.month)) return monthClosed()
  const review = await recordMonthlyCloseReview(env, draft, {
    id: input.id,
    actor: email,
    outcome: input.outcome,
    note: input.note,
    recordedAt: Date.now(),
  })
  if (!review) {
    if ((await monthlyCloseBranchRole(env, email, branch)) !== 'owner') {
      return new Response('Only the branch owner can record feedback.', { status: 403 })
    }
    return new Response(
      'This feedback form was already used. Open the draft to record another entry.',
      { status: 409 },
    )
  }
  return new Response(null, {
    status: 303,
    headers: { location: `/portal/reports/close/${branch}/${id}/review#feedback-${review.id}` },
  })
}

async function checkBillingSource(
  env: InvoiceEnv,
  draft: MonthlyCloseDraft,
  identities: readonly CloseRegisterInvoice[] | null,
): Promise<DraftSourceCheck | null> {
  const observed = await readSourceCoverage(env, draft.branchId, draft.month)
  if (!observed) return null
  const totalPaise = identities?.reduce((total, row) => total + row.totalPaise, 0) ?? 0
  if (!identities || !Number.isSafeInteger(totalPaise)) {
    return { observed, saved: null, sameIdentities: false }
  }
  const invoiceCount = identities.length
  const sameIdentities =
    observed.invoiceCount === invoiceCount &&
    observed.totalPaise === totalPaise &&
    (await snapshotHash(invoiceCoverageIdentityText(identities))) === observed.identitiesSha256
  return { observed, saved: { invoiceCount, totalPaise }, sameIdentities }
}

export async function readMonthlyCloseGstinEvidence(
  env: InvoiceEnv,
  email: string,
  branch: string,
  id: string,
  gstin: string,
) {
  const archive = await loadDraftPackage(env, email, branch, id)
  if (archive instanceof Response) return null
  const { draft, pkg } = archive
  const identities = readCloseRegisterInvoices(pkg.files['invoice-register.csv'].content)
  const source = await checkBillingSource(env, draft, identities)
  return { tax: readGstinDraftTotals(pkg.breakdown, gstin), source }
}

export async function compareMonthlyClose(
  env: InvoiceEnv,
  email: string,
  branch: string,
  id: string,
  page: number,
): Promise<Response> {
  const archive = await loadDraftPackage(env, email, branch, id)
  if (archive instanceof Response) return archive
  const { draft, pkg } = archive
  const evidence = await readEvidence(env, email, branch, draft.month, 'compare')
  if (evidence instanceof Response) return evidence
  const saved = {
    invoices: pkg.files['invoice-register.csv'].content,
    lineTax: pkg.files['line-tax-register.csv'].content,
  }
  const current = { invoices: evidence.register.file, lineTax: evidence.lineTax.file }
  const changes =
    saved.invoices === current.invoices && saved.lineTax === current.lineTax
      ? []
      : compareCloseRegisters(saved, current)
  const savedInvoices = readCloseRegisterInvoices(saved.invoices)
  const billingCheck = await checkBillingSource(env, draft, savedInvoices)
  const numbering = savedInvoices && reviewInvoiceNumbering(draft.month, savedInvoices)
  if (!(await monthlyCloseBranchRole(env, email, branch))) {
    return new Response(null, { status: 404 })
  }
  if (!changes) {
    return new Response('The saved and current register formats could not be compared.', {
      status: 422,
    })
  }
  const savedCredits = frozen(pkg, 'credit-note-register.csv')
  return renderMonthlyCloseComparison(
    draft,
    evidence.capturedAt,
    changes,
    page,
    billingCheck,
    numbering,
    {
      saved: pkg.schemaVersion === 2 ? pkg.sourceWatermark.creditNoteCount : null,
      current: evidence.creditNotes.summary.creditNoteCount,
      same: savedCredits?.content === evidence.creditNotes.file,
    },
  )
}

export async function downloadMonthlyClose(
  env: InvoiceEnv,
  email: string,
  branch: string,
  id: string,
  file: CloseDownload,
): Promise<Response> {
  const archive = await loadDraftPackage(env, email, branch, id)
  if (archive instanceof Response) return archive
  const { draft, bytes, pkg } = archive
  const csv = file === 'package.json' ? null : frozen(pkg, file)
  if (file !== 'package.json' && !csv) return new Response(null, { status: 404 })
  if (!(await auditMonthlyCloseDownload(env, email, draft, file))) {
    return new Response(null, { status: 404 })
  }
  return new Response(csv ? csv.content : bytes, {
    headers: {
      'cache-control': 'private, no-store',
      'content-type': csv ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="close-${branch}-${draft.month}-v${draft.version}-${file}"`,
      'x-invoice-close-sha256': csv ? csv.sha256 : draft.sha256,
    },
  })
}

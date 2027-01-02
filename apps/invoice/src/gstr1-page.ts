import { buildGstr3b, formatINR, GSTR3B_CSV_HEADER, gstr3bRows, istToday } from '@rgss/business'
import { gstinSchema } from '@rgss/types'
import { type Context, Hono } from 'hono'
import { html } from 'hono/html'
import { z } from 'zod'
import { snapshotHash } from './contracts'
import type { InvoiceEnv, PortalEnv } from './env'
import { type Gstr1Blocker, type Gstr1Report, readGstr1 } from './gstr1-report'
import { csvCell, csvFile } from './register-csv'

/**
 * GSTR-1 for one GSTIN and an ended IST month (finance-platform Phase 4):
 * Tables 7, 12 and 13 on a page, the JSON for the GST offline tool when
 * nothing blocks the month, and the working papers as CSV. Every download is
 * recorded with the hash of the file served (D1 0036).
 */

const monthKey = z.string().regex(/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/)
const selection = z.object({ gstin: gstinSchema.optional(), month: monthKey.optional() })
const EXPORT_SCHEMA_VERSION = 1

function previousMonth(today: string) {
  const [year, month] = today.slice(0, 7).split('-').map(Number) as [number, number]
  return month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, '0')}`
}

const percent = (bps: number) => `${bps / 100}%`
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`

function blockerText(blocker: Gstr1Blocker) {
  switch (blocker.kind) {
    case 'provisional':
      return `${count(blocker.invoices, 'test invoice')} and ${count(blocker.creditNotes, 'test credit note')} in the month: their tax rates weren't reviewed when they were issued.`
    case 'exceptions':
      return `${count(blocker.count, 'invoice')} at ${blocker.branchId} with missing or inconsistent tax facts. See the monthly GST review.`
    case 'coverage':
      return `${blocker.branchId}: ${blocker.detail}`
    case 'credit_note_pending':
      return `${count(blocker.count, 'credit note')} asked for before the month ended and not yet back from Admin.`
  }
}

function problemText(problem: Gstr1Report['gstr1']['problems'][number]) {
  switch (problem.kind) {
    case 'negative':
      return `Credit notes exceed invoices at ${percent(problem.rateBps)}${problem.sacCode ? ` under SAC ${problem.sacCode}` : ''} (Table ${problem.table === 'b2cs' ? '7' : '12'}). The CA decides how to report it.`
    case 'unrecognised_number':
      return `${problem.document === 'invoice' ? 'Invoice' : 'Credit note'} ${problem.number} is outside a known numbering series.`
    case 'gap':
      return `${problem.missing} numbers are missing in series ${problem.series} this month.`
    case 'nil_rated':
      return 'Some lines are taxed at 0%. Nil-rated supplies go in Table 8, which this page does not prepare.'
  }
}

/** GSTR-3B Table 3.1(a) from the same figures (FD-11), for the CA to enter. */
function gstr3bSection(report: Gstr1Report, query: URLSearchParams) {
  const summary = buildGstr3b(report.gstr1)
  const row = (
    label: string,
    amounts: { taxablePaise: number; cgstPaise: number; sgstPaise: number },
  ) =>
    html`<tr><th scope="row">${label}</th><td>${formatINR(amounts.taxablePaise)}</td><td>${formatINR(0)}</td><td>${formatINR(amounts.cgstPaise)}</td><td>${formatINR(amounts.sgstPaise)}</td><td>${formatINR(0)}</td></tr>`
  return html`<section aria-labelledby="gstr3b">
    <h2 id="gstr3b">GSTR-3B · Table 3.1(a)</h2>
    <p class="dashboard-note">Outward taxable supplies other than zero-rated, nil-rated and exempt, net of the credit notes issued in the month: the same figures as Table 7. Every supply here is intra-state to unregistered customers, so there is no integrated tax and no Table 3.2 row. This portal doesn't compute input tax credit (Table 4): your CA takes it from GSTR-2B.</p>
    <table aria-label="GSTR-3B Table 3.1(a)">
      <thead><tr><th scope="col">Figure</th><th scope="col">Taxable value</th><th scope="col">Integrated tax</th><th scope="col">Central tax</th><th scope="col">State tax</th><th scope="col">Cess</th></tr></thead>
      <tbody>
        ${row('3.1(a) outward taxable supplies', summary.outward)}
        ${row('Invoices issued in the month', summary.invoiced)}
        ${row('Credit notes issued in the month', summary.credited)}
      </tbody>
    </table>
    <p>Output tax on these supplies, before any input tax credit: <strong>${formatINR(summary.payablePaise)}</strong>.</p>
    ${summary.negative ? html`<p role="status">The month's credit notes exceed its invoices on a figure. GSTR-3B takes no negative value: the CA decides how to report it.</p>` : ''}
    ${report.fileable ? html`<p class="close-files"><a href="/portal/reports/gstr1/gstr3b.csv?${query}">GSTR-3B working paper (CSV)</a></p>` : html`<p class="dashboard-note">The working paper is offered once nothing above blocks the month.</p>`}
  </section>`
}

function renderPage(gstin: string | undefined, month: string, report: Gstr1Report | null) {
  const query = new URLSearchParams({ gstin: gstin ?? '', month })
  const gstr1 = report?.gstr1
  const issues = report
    ? [...report.blockers.map(blockerText), ...report.gstr1.problems.map(problemText)]
    : []
  return html`<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <link rel="stylesheet" href="/portal/styles.css"><title>GSTR-1 · Royal Glow</title></head>
    <body><main class="dashboard">
      <nav aria-label="Invoice portal">
        <a href="/portal/home?${new URLSearchParams({ month })}">Dashboard</a>
        <a href="/portal/reports/gst?${new URLSearchParams({ month })}">Monthly GST review</a>
        <a href="/portal/reports/gstin-close?${gstin ? query : new URLSearchParams({ month })}">GSTIN close coverage</a>
      </nav>
      <h1>GSTR-1</h1>
      <p class="dashboard-note">One registration's outward supplies for an ended IST month: B2C small (Table 7), the SAC summary (Table 12, B2C) and documents issued (Table 13). Credit notes are netted in the month they were issued.</p>
      <form method="get" class="dashboard-filters">
        <label>GSTIN <input name="gstin" value="${gstin ?? ''}" minlength="15" maxlength="15" spellcheck="false" autocapitalize="characters" required></label>
        <label>Return month (IST) <input name="month" type="month" value="${month}" required></label>
        <button type="submit">Prepare GSTR-1</button>
      </form>
      ${
        !gstin || !report || !gstr1
          ? ''
          : html`<section aria-labelledby="gstr1-status">
        <h2 id="gstr1-status">${report.fileable ? 'Ready for the CA' : 'Not ready to file'}</h2>
        <p>${report.branches.length ? `Branches: ${report.branches.join(', ')}` : 'No invoices or credit notes under this GSTIN in the month.'} · ${report.invoiceCount} invoices (${report.usageCount} ₹0 membership sessions) · ${report.creditNoteCount} credit notes · period ${gstr1.fp}, place of supply ${gstr1.pos}</p>
        ${issues.length ? html`<ul role="status">${issues.map((issue) => html`<li>${issue}</li>`)}</ul>` : ''}
        <p class="close-files">
          ${report.fileable ? html`<a href="/portal/reports/gstr1/gstr1.json?${query}">GSTR-1 JSON</a>` : ''}
          ${report.branches.length ? html`<a href="/portal/reports/gstr1/gstr1.csv?${query}">Working papers (CSV)</a>` : ''}
        </p>
        <p class="dashboard-note">The JSON follows the published GSTR-1 layout for these tables. Import it into the GST offline tool and check it there before uploading; it hasn't been validated against the GST portal.</p>
      </section>
      <section aria-labelledby="table-7">
        <h2 id="table-7">Table 7 · B2C small (intra-state)</h2>
        <table aria-label="B2C small by rate">
          <thead><tr><th scope="col">Rate</th><th scope="col">Invoiced taxable</th><th scope="col">Credited taxable</th><th scope="col">Net taxable</th><th scope="col">CGST</th><th scope="col">SGST</th></tr></thead>
          <tbody>${gstr1.b2cs.map(
            (row) =>
              html`<tr><th scope="row">${percent(row.rateBps)}</th><td>${formatINR(row.invoiced.taxablePaise)}</td><td>${formatINR(row.credited.taxablePaise)}</td><td>${formatINR(row.taxablePaise)}</td><td>${formatINR(row.cgstPaise)}</td><td>${formatINR(row.sgstPaise)}</td></tr>`,
          )}</tbody>
        </table>
      </section>
      <section aria-labelledby="table-12">
        <h2 id="table-12">Table 12 · SAC summary (B2C)</h2>
        <table aria-label="SAC summary">
          <thead><tr><th scope="col">SAC</th><th scope="col">Description</th><th scope="col">Rate</th><th scope="col">Net taxable</th><th scope="col">CGST</th><th scope="col">SGST</th></tr></thead>
          <tbody>${gstr1.hsn.map(
            (row) =>
              html`<tr><th scope="row">${row.sacCode}</th><td>${row.description}</td><td>${percent(row.rateBps)}</td><td>${formatINR(row.taxablePaise)}</td><td>${formatINR(row.cgstPaise)}</td><td>${formatINR(row.sgstPaise)}</td></tr>`,
          )}</tbody>
        </table>
      </section>
      <section aria-labelledby="table-13">
        <h2 id="table-13">Table 13 · Documents issued</h2>
        <table aria-label="Documents issued">
          <thead><tr><th scope="col">Document</th><th scope="col">From</th><th scope="col">To</th><th scope="col">Issued</th><th scope="col">Missing</th></tr></thead>
          <tbody>${gstr1.series.map(
            (row) =>
              html`<tr><th scope="row">${row.kind === 'invoice' ? 'Invoices' : 'Credit notes'} · ${row.series}</th><td>${row.from}</td><td>${row.to}</td><td>${row.count}</td><td>${row.missing}</td></tr>`,
          )}</tbody>
        </table>
      </section>
      ${gstr3bSection(report, query)}`
      }
    </main></body></html>`
}

function workingPapers(report: Gstr1Report) {
  const header = [
    'table',
    'series',
    'sac_code',
    'description',
    'rate_bps',
    'invoiced_taxable_paise',
    'credited_taxable_paise',
    'net_taxable_paise',
    'net_cgst_paise',
    'net_sgst_paise',
    'from',
    'to',
    'issued',
    'missing',
  ]
  const { gstr1 } = report
  const rows = [
    ...gstr1.b2cs.map((row) => [
      '7 B2C small',
      null,
      null,
      null,
      row.rateBps,
      row.invoiced.taxablePaise,
      row.credited.taxablePaise,
      row.taxablePaise,
      row.cgstPaise,
      row.sgstPaise,
      null,
      null,
      null,
      null,
    ]),
    ...gstr1.hsn.map((row) => [
      '12 SAC summary B2C',
      null,
      row.sacCode,
      row.description,
      row.rateBps,
      row.invoiced.taxablePaise,
      row.credited.taxablePaise,
      row.taxablePaise,
      row.cgstPaise,
      row.sgstPaise,
      null,
      null,
      null,
      null,
    ]),
    ...gstr1.series.map((row) => [
      row.kind === 'invoice' ? '13 invoices' : '13 credit notes',
      row.series,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      row.from,
      row.to,
      row.count,
      row.missing,
    ]),
  ]
  return {
    file: csvFile([header.join(','), ...rows.map((row) => row.map(csvCell).join(','))]),
    rowCount: rows.length,
  }
}

async function recordExport(
  env: InvoiceEnv,
  email: string,
  kind: 'gstr1_json' | 'gstr1_csv' | 'gstr3b_csv',
  report: Gstr1Report,
  file: string,
  rowCount: number,
) {
  const invoiced = report.gstr1.b2cs.reduce((total, row) => total + row.invoiced.taxablePaise, 0)
  const write = await env.DB.prepare(`
    INSERT INTO invoice_report_export (id, actor_email, source, report_kind, month, branch_id,
      gstin, generated_at, document_count, row_count, total_paise, content_sha256, schema_version)
    SELECT ?1, ?2, ?3, ?4, ?5, NULL, ?6, ?7, ?8, ?9, ?10, ?11, ?12
    WHERE EXISTS (SELECT 1 FROM invoice_effective_grant WHERE email = ?2
        AND role IN ('owner', 'manager', 'accountant'))
      AND NOT EXISTS (SELECT 1 FROM json_each(?13) exported
        WHERE NOT EXISTS (SELECT 1 FROM invoice_effective_grant g
          WHERE g.email = ?2 AND g.branch_id = exported.value
            AND g.role IN ('owner', 'manager', 'accountant')))
  `)
    .bind(
      crypto.randomUUID(),
      email,
      env.BILLING_SOURCE,
      kind,
      report.gstr1.month,
      report.gstr1.gstin,
      Date.now(),
      report.invoiceCount + report.creditNoteCount,
      rowCount,
      // The month's invoiced taxable value, before credit notes.
      invoiced,
      await snapshotHash(file),
      EXPORT_SCHEMA_VERSION,
      JSON.stringify(report.branches),
    )
    .run()
  return write.meta.changes === 1
}

export const gstr1Routes = new Hono<PortalEnv>()

async function load(c: Context<PortalEnv>) {
  const parsed = selection.safeParse({
    gstin: c.req.query('gstin')?.trim().toUpperCase() || undefined,
    month: c.req.query('month') || undefined,
  })
  if (!parsed.success) {
    return new Response('Enter a 15-character GSTIN with a valid check character and a month.', {
      status: 400,
    })
  }
  const { gstin, month = previousMonth(istToday()) } = parsed.data
  if (month >= istToday().slice(0, 7)) {
    return new Response('Choose an IST month that has ended.', { status: 422 })
  }
  const report = gstin ? await readGstr1(c.env, c.get('email'), gstin, month) : null
  return { gstin, month, report }
}

gstr1Routes.get('/', async (c) => {
  const loaded = await load(c)
  if (loaded instanceof Response) return loaded
  const { gstin, month, report } = loaded
  if (report instanceof Response) return report
  if (gstin && !report) return c.text('You have no branch in the invoice portal.', 403)
  return c.html(renderPage(gstin, month, report))
})

gstr1Routes.get('/gstr1.json', async (c) => {
  const loaded = await load(c)
  if (loaded instanceof Response) return loaded
  const { gstin, report } = loaded
  if (!gstin) return c.text('Choose a GSTIN.', 400)
  if (report instanceof Response) return report
  if (!report) return c.text('You have no branch in the invoice portal.', 403)
  if (!report.fileable) {
    return c.text('This month is not ready to file. Open the GSTR-1 page for what blocks it.', 409)
  }
  const file = JSON.stringify(report.gstr1.json)
  const rows =
    report.gstr1.json.b2cs.length +
    report.gstr1.json.hsn.hsn_b2c.length +
    report.gstr1.series.length
  if (!(await recordExport(c.env, c.get('email'), 'gstr1_json', report, file, rows))) {
    return c.text('Your access changed. Open the GSTR-1 page again.', 403)
  }
  return new Response(file, {
    headers: {
      'cache-control': 'private, no-store',
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="gstr1-${report.gstr1.gstin}-${report.gstr1.fp}.json"`,
    },
  })
})

gstr1Routes.get('/gstr1.csv', async (c) => {
  const loaded = await load(c)
  if (loaded instanceof Response) return loaded
  const { gstin, report } = loaded
  if (!gstin) return c.text('Choose a GSTIN.', 400)
  if (report instanceof Response) return report
  if (!report) return c.text('You have no branch in the invoice portal.', 403)
  if (!report.branches.length) {
    return c.text('No invoices or credit notes under this GSTIN in the month.', 404)
  }
  const { file, rowCount } = workingPapers(report)
  if (!(await recordExport(c.env, c.get('email'), 'gstr1_csv', report, file, rowCount))) {
    return c.text('Your access changed. Open the GSTR-1 page again.', 403)
  }
  return new Response(file, {
    headers: {
      'cache-control': 'private, no-store',
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="gstr1-${report.gstr1.gstin}-${report.gstr1.fp}.csv"`,
    },
  })
})

gstr1Routes.get('/gstr3b.csv', async (c) => {
  const loaded = await load(c)
  if (loaded instanceof Response) return loaded
  const { gstin, report } = loaded
  if (!gstin) return c.text('Choose a GSTIN.', 400)
  if (report instanceof Response) return report
  if (!report) return c.text('You have no branch in the invoice portal.', 403)
  if (!report.fileable) {
    return c.text('This month is not ready. Open the GSTR-1 page for what blocks it.', 409)
  }
  const rows = gstr3bRows(buildGstr3b(report.gstr1))
  const file = csvFile([
    GSTR3B_CSV_HEADER.join(','),
    ...rows.map((row) => row.map(csvCell).join(',')),
  ])
  if (!(await recordExport(c.env, c.get('email'), 'gstr3b_csv', report, file, rows.length))) {
    return c.text('Your access changed. Open the GSTR-1 page again.', 403)
  }
  return new Response(file, {
    headers: {
      'cache-control': 'private, no-store',
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="gstr3b-${report.gstr1.gstin}-${report.gstr1.fp}.csv"`,
    },
  })
})

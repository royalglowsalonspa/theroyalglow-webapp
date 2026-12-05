import { formatDateIN, formatINR, IST_TIME_ZONE, istToday } from '@rgss/business'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { html } from 'hono/html'
import { z } from 'zod'
import {
  type AccountCode,
  aggregateTotals,
  balanceSheet,
  debitOnly,
  deriveJournal,
  financialYearStart,
  JOURNAL_CSV_HEADER,
  type JournalEntry,
  type JournalLine,
  journalRows,
  LEDGER_ACCOUNTS,
  ledgerAccount,
  MANUAL_ACCOUNTS,
  mergeTotals,
  profitAndLoss,
  totalsOf,
  trialBalanceWithOpening,
} from './books-ledger'
import {
  type BooksBalances,
  type MonthBooks,
  postJournalEntry,
  readBooksBalances,
  readJournalEntry,
  readMonthBooks,
} from './books-store'
import { invoiceId, snapshotHash } from './contracts'
import type { PortalEnv } from './env'
import { monthlyCloseBranchRole } from './monthly-close-store'
import { csvCell, csvFile } from './register-csv'

/**
 * A branch's books for an IST month (finance-platform SM-12, FD-6): the
 * profit and loss, the trial balance with balances brought forward, the
 * balance sheet at the month's end and the journal, all derived from the
 * documents, plus manual entries the branch Owner posts (D1 0038, 0039). The
 * CA and the Manager read and download the journal; only the Owner posts or
 * reverses.
 */
const booksPath = '/portal/books'
const EXPORT_SCHEMA_VERSION = 1
const MAX_FORM_LINES = 6
const monthKey = z.string().regex(/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/)
const dayKey = z.iso.date()
const timestamp = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: IST_TIME_ZONE,
})
const shortDate = (day: string) => formatDateIN(new Date(`${day}T00:00:00Z`))
const rupees = z
  .string()
  .trim()
  .regex(/^(\d{1,8}(\.\d{1,2})?)?$/)
  .transform((text) => {
    if (!text) return 0
    const [whole = '0', fraction = ''] = text.split('.')
    return Number(whole) * 100 + Number(fraction.padEnd(2, '0'))
  })
const manualCodes = MANUAL_ACCOUNTS.map((account) => account.code) as [string, ...string[]]

const entryForm = z.object({
  branch: invoiceId,
  month: monthKey,
  id: z.uuid(),
  date: dayKey,
  memo: z.string().trim().min(1).max(300),
})
const entryLine = z.object({
  account: z.union([z.literal(''), z.enum(manualCodes)]),
  debit: rupees,
  credit: rupees,
})
const reverseForm = z.strictObject({
  branch: invoiceId,
  month: monthKey,
  id: z.uuid(),
  entry: z.uuid(),
  date: dayKey,
  memo: z.string().trim().min(1).max(300),
})

function booksUrl(branch: string, month: string) {
  return `${booksPath}?${new URLSearchParams({ branch, month })}`
}

function page(body: ReturnType<typeof html>, branch?: string) {
  const scope = branch ? `?${new URLSearchParams({ branch })}` : ''
  return html`<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <link rel="stylesheet" href="/portal/styles.css"><title>Books · Royal Glow</title>
    </head><body><main class="dashboard"><nav aria-label="Invoice portal">
      <a href="/portal/home${scope}">Invoice dashboard</a>
      <a href="/portal/statements${scope}">Bank and provider statements</a>
    </nav><h1>Books</h1>${body}</main></body></html>`
}

const accountName = (code: string) => ledgerAccount(code)?.name ?? code
const money = (paise: number) => (paise ? formatINR(paise) : '')
/** A balance: positive is a debit balance, negative a credit balance. */
const drCr = (paise: number) =>
  paise > 0 ? `${formatINR(paise)} Dr` : paise < 0 ? `${formatINR(-paise)} Cr` : ''
function monthEnd(month: string) {
  const [year, m] = month.split('-').map(Number) as [number, number]
  return new Date(Date.UTC(year, m, 0)).toISOString().slice(0, 10)
}

function linesTable(lines: readonly JournalLine[]) {
  return html`<table class="books-lines"><tbody>${lines.map(
    (line) => html`<tr><td>${line.account} ${accountName(line.account)}</td>
      <td>${money(line.debit)}</td><td>${money(line.credit)}</td></tr>`,
  )}</tbody></table>`
}

function reverseFormFor(entry: JournalEntry, branch: string, month: string, today: string) {
  const manual = entry.manual
  if (!manual || manual.reversesId || manual.reversedBy) return ''
  return html`<form action="${booksPath}/entries/reverse" method="post" class="close-review-form">
    <input type="hidden" name="branch" value="${branch}">
    <input type="hidden" name="month" value="${month}">
    <input type="hidden" name="id" value="${crypto.randomUUID()}">
    <input type="hidden" name="entry" value="${manual.id}">
    <label>Reversal date <input type="date" name="date" value="${today < manual.date ? manual.date : today}" min="${manual.date}" required></label>
    <label>Reason <input name="memo" maxlength="300" required></label>
    <button type="submit">Reverse this entry</button></form>`
}

function manualNote(entry: JournalEntry) {
  const manual = entry.manual
  if (!manual) return ''
  return html`<p class="dashboard-note">By <span class="email-address">${manual.createdBy}</span> · ${timestamp.format(manual.createdAt)} IST${
    manual.reversesId ? ' · reverses an earlier entry' : ''
  }${manual.reversedBy ? ' · reversed' : ''}</p>`
}

function postForm(branch: string, month: string, today: string) {
  const options = html`<option value="">Account</option>${MANUAL_ACCOUNTS.map(
    (account) =>
      html`<option value="${account.code}">${account.code} ${account.name}${
        debitOnly(account.code) ? ' (debit only: GST paid)' : ''
      }</option>`,
  )}`
  return html`<h2>Post a manual entry</h2>
    <form action="${booksPath}/entries" method="post" class="close-review-form">
      <input type="hidden" name="branch" value="${branch}">
      <input type="hidden" name="month" value="${month}">
      <input type="hidden" name="id" value="${crypto.randomUUID()}">
      <label>Date <input type="date" name="date" value="${today.slice(0, 7) === month ? today : `${month}-01`}" required></label>
      <label>Memo <input name="memo" maxlength="300" required></label>
      <p class="dashboard-note">Each line is a debit or a credit in rupees; the debits must equal the credits. For what the documents don't record: salaries, rent paid outside the portal, opening balances (for example cash and bank against owner's capital on the first day). Revenue and output GST come only from tax documents; GST paid to the government is a debit to output CGST and SGST against the bank.</p>
      <div class="gst-review-table"><table><thead><tr><th scope="col">Account</th><th scope="col">Debit (₹)</th><th scope="col">Credit (₹)</th></tr></thead>
      <tbody>${Array.from(
        { length: MAX_FORM_LINES },
        (
          _,
          i,
        ) => html`<tr><td><select name="account${i}" aria-label="Line ${i + 1} account">${options}</select></td>
          <td><input name="debit${i}" inputmode="decimal" pattern="[0-9]{1,8}([.][0-9]{1,2})?" aria-label="Line ${i + 1} debit"></td>
          <td><input name="credit${i}" inputmode="decimal" pattern="[0-9]{1,8}([.][0-9]{1,2})?" aria-label="Line ${i + 1} credit"></td></tr>`,
      )}</tbody></table></div>
      <button type="submit">Post entry</button>
    </form>`
}

function balanceSheetSection(
  month: string,
  today: string,
  balances: BooksBalances,
  journal: readonly JournalEntry[],
) {
  const sheet = balanceSheet(
    aggregateTotals(balances.earlier),
    mergeTotals(aggregateTotals(balances.year), totalsOf(journal)),
  )
  const end = monthEnd(month)
  const at = today < end ? today : end
  const rows = (items: { code: string; name: string; amountPaise: number }[]) =>
    items.map(
      (row) =>
        html`<tr><th scope="row">${row.code} ${row.name}</th><td>${formatINR(row.amountPaise)}</td></tr>`,
    )
  return html`<h2>Balance sheet at ${shortDate(at)}</h2>
    <div class="gst-review-table"><table><tbody>
      ${rows(sheet.assets)}
      <tr><th scope="row">Assets</th><td><strong>${formatINR(sheet.assetsPaise)}</strong></td></tr>
      ${rows(sheet.liabilities)}
      ${rows(sheet.capital)}
      <tr><th scope="row">Profit brought forward from earlier financial years</th><td>${formatINR(sheet.profitBroughtForwardPaise)}</td></tr>
      <tr><th scope="row">Profit this financial year (from ${shortDate(financialYearStart(month))})</th><td>${formatINR(sheet.profitThisYearPaise)}</td></tr>
      <tr><th scope="row">Liabilities, capital and profit</th><td><strong>${formatINR(sheet.fundsPaise)}</strong></td></tr>
    </tbody></table></div>
    ${sheet.balanced ? '' : html`<p role="alert">The balance sheet doesn't balance. Report this: every entry should balance.</p>`}
    <p class="dashboard-note">A negative amount is a balance on the other side: a negative bank balance is an overdraft or a payment recorded without its receipt. Input GST is the GST on supplier bills; where your rates give no input tax credit, ask your CA whether to move it to expenses with a manual entry. The year's profit isn't closed to capital: the CA closes the year.</p>`
}

function render(
  branches: string[],
  branch: string | undefined,
  month: string,
  books: MonthBooks | null,
  balances: BooksBalances | null,
  role: string | null,
  today: string,
  error?: string,
) {
  const filters = html`<form action="${booksPath}" method="get" class="dashboard-filters">
    <label>Branch<select name="branch" required><option value="">Select a branch</option>
      ${branches.map((b) => html`<option value="${b}" ${b === branch ? 'selected' : ''}>${b}</option>`)}
    </select></label>
    <label>Month <input type="month" name="month" value="${month}" required></label>
    <button type="submit">View books</button></form>`
  if (!branch || !books || !balances) return page(html`${filters}`, branch)
  const journal = deriveJournal(books.documents)
  const opening = mergeTotals(aggregateTotals(balances.earlier), aggregateTotals(balances.year))
  const balance = trialBalanceWithOpening(opening, journal)
  const pnl = profitAndLoss(journal)
  const { notes } = books
  const before = balances.notes
  const owner = role === 'owner'
  return page(
    html`${filters}
    ${error ? html`<p role="alert">${error}</p>` : ''}
    <p class="dashboard-note">Derived from the month's invoices, credit notes, refunds paid back, approved cash counts, bank deposits, supplier bills and payments, plus manual entries. ${books.closed ? 'The month is closed: its books no longer change.' : 'The month is open: its books change as documents arrive.'}</p>
    ${notes.provisional ? html`<p>${notes.provisional} test invoices or credit notes (tax rates not reviewed) are left out.</p>` : ''}
    ${notes.missingFacts ? html`<p role="status">${notes.missingFacts} invoices have no saved tax facts and can't be booked. Publish their billing source check.</p>` : ''}
    ${notes.unapprovedCashDays ? html`<p>${notes.unapprovedCashDays} cash days wait for an approved count; their variance isn't booked yet.</p>` : ''}
    ${before.missingFacts || before.provisional ? html`<p>Before this month: ${before.missingFacts} invoices without saved tax facts and ${before.provisional} test documents are left out of the balances brought forward.</p>` : ''}
    ${before.unindexed ? html`<p role="status">${before.unindexed} earlier split payments are still being read from their invoices, so cash and bank balances may be off between them. Reload the page.</p>` : ''}
    <p><a href="${booksPath}/journal.csv?${new URLSearchParams({ branch, month })}">Download the month's journal (CSV)</a> · one row per line, amounts in paise; each download is recorded.</p>
    <h2>Profit and loss of the month</h2>
    <div class="gst-review-table"><table><tbody>
      ${pnl.income.map((row) => html`<tr><th scope="row">${row.code} ${row.name}</th><td>${formatINR(row.amountPaise)}</td></tr>`)}
      <tr><th scope="row">Income</th><td><strong>${formatINR(pnl.incomePaise)}</strong></td></tr>
      ${pnl.expenses.map((row) => html`<tr><th scope="row">${row.code} ${row.name}</th><td>${formatINR(row.amountPaise)}</td></tr>`)}
      <tr><th scope="row">Expenses</th><td><strong>${formatINR(pnl.expensesPaise)}</strong></td></tr>
      <tr><th scope="row">${pnl.profitPaise < 0 ? 'Loss' : 'Profit'}</th><td><strong>${formatINR(Math.abs(pnl.profitPaise))}</strong></td></tr>
    </tbody></table></div>
    <h2>Trial balance</h2>
    <div class="gst-review-table"><table><thead><tr><th scope="col">Account</th><th scope="col">Brought forward</th><th scope="col">Debit</th><th scope="col">Credit</th><th scope="col">Carried forward</th></tr></thead><tbody>
      ${balance.rows.map((row) => html`<tr><td>${row.code} ${row.name}</td><td>${drCr(row.openingPaise)}</td><td>${money(row.debitPaise)}</td><td>${money(row.creditPaise)}</td><td>${drCr(row.closingPaise)}</td></tr>`)}
      <tr><th scope="row">Total</th><td></td><td><strong>${formatINR(balance.debitPaise)}</strong></td><td><strong>${formatINR(balance.creditPaise)}</strong></td><td></td></tr>
    </tbody></table></div>
    ${balance.debitPaise === balance.creditPaise && balance.openingPaise === 0 ? '' : html`<p role="alert">The debits and credits differ. Report this: every entry should balance.</p>`}
    ${balanceSheetSection(month, today, balances, journal)}
    <h2>Journal</h2>
    ${
      journal.length
        ? html`<ol class="books-journal">${journal.map(
            (
              entry,
            ) => html`<li><p><time datetime="${entry.date}">${shortDate(entry.date)}</time> · <strong>${entry.reference}</strong> · ${entry.memo}</p>
              ${manualNote(entry)}${linesTable(entry.lines)}${owner ? reverseFormFor(entry, branch, month, today) : ''}</li>`,
          )}</ol>`
        : html`<p>No entries this month.</p>`
    }
    ${owner && !books.closed ? postForm(branch, month, today) : ''}
    ${owner && books.closed ? html`<p class="dashboard-note">Reopen the month to post an entry dated in it. A reversal is dated in an open month.</p>` : ''}
    <p class="dashboard-note">Accounts: ${LEDGER_ACCOUNTS.map((account) => `${account.code} ${account.name}`).join(' · ')}.</p>`,
    branch,
  )
}

async function readBranches(c: Context<PortalEnv>) {
  const { results } = await c.env.DB.prepare(`
    SELECT branch_id AS branch FROM invoice_effective_grant
    WHERE email = ? AND role IN ('owner', 'manager', 'accountant') ORDER BY branch_id`)
    .bind(c.get('email'))
    .all<{ branch: string }>()
  return results.map(({ branch }) => branch)
}

async function show(
  c: Context<PortalEnv>,
  branch: string | undefined,
  month: string,
  status: 200 | 400 | 409 | 422 = 200,
  error?: string,
) {
  const email = c.get('email')
  const branches = await readBranches(c)
  if (branch && !branches.includes(branch)) return c.notFound()
  const [books, role] = branch
    ? await Promise.all([
        readMonthBooks(c.env, email, branch, month),
        monthlyCloseBranchRole(c.env, email, branch),
      ])
    : [null, null]
  if (branch && !books) return c.notFound()
  // Read only after readMonthBooks confirmed the reader's access to the branch.
  const balances =
    branch && books
      ? await readBooksBalances(c.env, branch, month, financialYearStart(month))
      : null
  return c.html(render(branches, branch, month, books, balances, role, istToday(), error), status)
}

function sameOrigin(c: Context<PortalEnv>) {
  if (c.req.header('origin') !== new URL(c.req.url).origin)
    return c.text('Same-origin form required.', 403)
  if (c.req.header('content-type')?.split(';')[0] !== 'application/x-www-form-urlencoded')
    return c.text('Expected a journal entry form.', 415)
  return null
}

export const booksRoutes = new Hono<PortalEnv>()

booksRoutes.get('/', async (c) => {
  const branch = invoiceId.optional().safeParse(c.req.query('branch') || undefined)
  const month = monthKey.optional().safeParse(c.req.query('month') || undefined)
  if (!branch.success || !month.success) return c.text('Choose a valid branch and month.', 400)
  return show(c, branch.data, month.data ?? istToday().slice(0, 7))
})

// The month's journal for the CA: one row per line of every entry, derived and
// manual, amounts in paise. Each download is recorded with the file's hash.
booksRoutes.get('/journal.csv', async (c) => {
  const branch = invoiceId.safeParse(c.req.query('branch'))
  const month = monthKey.safeParse(c.req.query('month'))
  if (!branch.success || !month.success) return c.text('Choose a valid branch and month.', 400)
  const email = c.get('email')
  const books = await readMonthBooks(c.env, email, branch.data, month.data)
  if (!books) return c.notFound()
  const journal = deriveJournal(books.documents)
  const rows = journalRows(journal)
  const file = csvFile([
    JOURNAL_CSV_HEADER.join(','),
    ...rows.map((row) => row.map(csvCell).join(',')),
  ])
  const debits = journal.reduce(
    (sum, entry) => sum + entry.lines.reduce((total, line) => total + line.debit, 0),
    0,
  )
  const write = await c.env.DB.prepare(`
    INSERT INTO invoice_report_export (id, actor_email, source, report_kind, month, branch_id,
      gstin, generated_at, document_count, row_count, total_paise, content_sha256, schema_version)
    SELECT ?1, ?2, ?3, 'journal_csv', ?4, ?5, NULL, ?6, ?7, ?8, ?9, ?10, ?11
    WHERE EXISTS (SELECT 1 FROM invoice_effective_grant WHERE email = ?2 AND branch_id = ?5
      AND role IN ('owner', 'manager', 'accountant'))`)
    .bind(
      crypto.randomUUID(),
      email,
      c.env.BILLING_SOURCE,
      month.data,
      branch.data,
      Date.now(),
      journal.length,
      rows.length,
      debits,
      await snapshotHash(file),
      EXPORT_SCHEMA_VERSION,
    )
    .run()
  if (write.meta.changes !== 1) return c.text('Your access changed. Open the books again.', 403)
  return new Response(file, {
    headers: {
      'cache-control': 'private, no-store',
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="journal-${branch.data}-${month.data}.csv"`,
    },
  })
})

booksRoutes.use('*', bodyLimit({ maxSize: 8192, onError: (c) => c.text('Form too large.', 413) }))

booksRoutes.post('/entries', async (c) => {
  const refused = sameOrigin(c)
  if (refused) return refused
  const body = await c.req.parseBody()
  const form = entryForm.safeParse(body)
  const rows = Array.from({ length: MAX_FORM_LINES }, (_, i) =>
    entryLine.safeParse({
      account: body[`account${i}`] ?? '',
      debit: body[`debit${i}`] ?? '',
      credit: body[`credit${i}`] ?? '',
    }),
  )
  if (!form.success || rows.some((row) => !row.success)) {
    return c.text('Check the date, the memo, the accounts and the amounts.', 400)
  }
  const { branch, month, id, date, memo } = form.data
  const role = await monthlyCloseBranchRole(c.env, c.get('email'), branch)
  if (!role) return c.notFound()
  if (role !== 'owner') return c.text('Only the branch Owner posts journal entries.', 403)
  const lines: JournalLine[] = []
  for (const [i, row] of rows.entries()) {
    if (!row.success) continue
    const { account, debit, credit } = row.data
    if (!account && !debit && !credit) continue
    if (!account || debit > 0 === credit > 0) {
      return show(
        c,
        branch,
        month,
        422,
        `Line ${i + 1} needs an account and either a debit or a credit.`,
      )
    }
    if (credit > 0 && debitOnly(account)) {
      return show(
        c,
        branch,
        month,
        422,
        `Line ${i + 1}: ${accountName(account)} takes only debits here, for GST paid. Output GST arises from invoices and credit notes.`,
      )
    }
    lines.push({ account: account as AccountCode, debit, credit })
  }
  const debits = lines.reduce((sum, line) => sum + line.debit, 0)
  const credits = lines.reduce((sum, line) => sum + line.credit, 0)
  if (lines.length < 2 || debits !== credits) {
    return show(
      c,
      branch,
      month,
      422,
      `An entry needs at least two lines and equal debits and credits (debits ${formatINR(debits)}, credits ${formatINR(credits)}).`,
    )
  }
  const result = await postJournalEntry(c.env, {
    id,
    email: c.get('email'),
    branch,
    date,
    memo,
    lines,
    reversesId: null,
  })
  if (result === 'conflict') return c.text('This entry was already posted differently.', 409)
  return c.redirect(booksUrl(branch, date.slice(0, 7)), 303)
})

booksRoutes.post('/entries/reverse', async (c) => {
  const refused = sameOrigin(c)
  if (refused) return refused
  const form = reverseForm.safeParse(await c.req.parseBody())
  if (!form.success) return c.text('Enter the reversal date and a reason.', 400)
  const { branch, month, id, entry, date, memo } = form.data
  const role = await monthlyCloseBranchRole(c.env, c.get('email'), branch)
  if (!role) return c.notFound()
  if (role !== 'owner') return c.text('Only the branch Owner reverses journal entries.', 403)
  const original = await readJournalEntry(c.env, branch, entry)
  if (!original) return c.notFound()
  if (original.reversesId) return c.text('A reversal is not reversed; post a new entry.', 409)
  if (original.reversedBy && original.reversedBy !== id) {
    return c.text('This entry is already reversed.', 409)
  }
  const result = await postJournalEntry(c.env, {
    id,
    email: c.get('email'),
    branch,
    date,
    memo,
    lines: original.lines.map((line) => ({
      account: line.account,
      debit: line.credit,
      credit: line.debit,
    })),
    reversesId: entry,
  })
  if (result === 'conflict') return c.text('This reversal was already posted differently.', 409)
  return c.redirect(booksUrl(branch, month), 303)
})

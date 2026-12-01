import { formatDateIN, formatINR, IST_TIME_ZONE, istToday } from '@rgss/business'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { html } from 'hono/html'
import { z } from 'zod'
import {
  type AccountCode,
  deriveJournal,
  type JournalEntry,
  type JournalLine,
  LEDGER_ACCOUNTS,
  ledgerAccount,
  MANUAL_ACCOUNTS,
  profitAndLoss,
  trialBalance,
} from './books-ledger'
import { type MonthBooks, postJournalEntry, readJournalEntry, readMonthBooks } from './books-store'
import { invoiceId } from './contracts'
import type { PortalEnv } from './env'
import { monthlyCloseBranchRole } from './monthly-close-store'

/**
 * A branch's books for an IST month (finance-platform SM-12, FD-6): the
 * profit and loss, the trial balance of the month's entries and the journal,
 * all derived from the documents, plus manual entries the branch Owner posts
 * (D1 0038). The CA and the Manager read; only the Owner posts or reverses.
 */
const booksPath = '/portal/books'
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
    (account) => html`<option value="${account.code}">${account.code} ${account.name}</option>`,
  )}`
  return html`<h2>Post a manual entry</h2>
    <form action="${booksPath}/entries" method="post" class="close-review-form">
      <input type="hidden" name="branch" value="${branch}">
      <input type="hidden" name="month" value="${month}">
      <input type="hidden" name="id" value="${crypto.randomUUID()}">
      <label>Date <input type="date" name="date" value="${today.slice(0, 7) === month ? today : `${month}-01`}" required></label>
      <label>Memo <input name="memo" maxlength="300" required></label>
      <p class="dashboard-note">Each line is a debit or a credit in rupees; the debits must equal the credits. For what the documents don't record: salaries, rent paid outside the portal, opening balances. Output GST and revenue come only from tax documents.</p>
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

function render(
  branches: string[],
  branch: string | undefined,
  month: string,
  books: MonthBooks | null,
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
  if (!branch || !books) return page(html`${filters}`, branch)
  const journal = deriveJournal(books.documents)
  const balance = trialBalance(journal)
  const pnl = profitAndLoss(journal)
  const { notes } = books
  const owner = role === 'owner'
  return page(
    html`${filters}
    ${error ? html`<p role="alert">${error}</p>` : ''}
    <p class="dashboard-note">Derived from the month's invoices, credit notes, refunds paid back, approved cash counts, bank deposits, supplier bills and payments, plus manual entries. ${books.closed ? 'The month is closed: its books no longer change.' : 'The month is open: its books change as documents arrive.'}</p>
    ${notes.provisional ? html`<p>${notes.provisional} test invoices or credit notes (tax rates not reviewed) are left out.</p>` : ''}
    ${notes.missingFacts ? html`<p role="status">${notes.missingFacts} invoices have no saved tax facts and can't be booked. Publish their billing source check.</p>` : ''}
    ${notes.unapprovedCashDays ? html`<p>${notes.unapprovedCashDays} cash days wait for an approved count; their variance isn't booked yet.</p>` : ''}
    <h2>Profit and loss</h2>
    <div class="gst-review-table"><table><tbody>
      ${pnl.income.map((row) => html`<tr><th scope="row">${row.code} ${row.name}</th><td>${formatINR(row.amountPaise)}</td></tr>`)}
      <tr><th scope="row">Income</th><td><strong>${formatINR(pnl.incomePaise)}</strong></td></tr>
      ${pnl.expenses.map((row) => html`<tr><th scope="row">${row.code} ${row.name}</th><td>${formatINR(row.amountPaise)}</td></tr>`)}
      <tr><th scope="row">Expenses</th><td><strong>${formatINR(pnl.expensesPaise)}</strong></td></tr>
      <tr><th scope="row">${pnl.profitPaise < 0 ? 'Loss' : 'Profit'}</th><td><strong>${formatINR(Math.abs(pnl.profitPaise))}</strong></td></tr>
    </tbody></table></div>
    <h2>Trial balance of the month's entries</h2>
    <div class="gst-review-table"><table><thead><tr><th scope="col">Account</th><th scope="col">Debit</th><th scope="col">Credit</th></tr></thead><tbody>
      ${balance.rows.map((row) => html`<tr><td>${row.code} ${row.name}</td><td>${money(row.debitPaise)}</td><td>${money(row.creditPaise)}</td></tr>`)}
      <tr><th scope="row">Total</th><td><strong>${formatINR(balance.debitPaise)}</strong></td><td><strong>${formatINR(balance.creditPaise)}</strong></td></tr>
    </tbody></table></div>
    ${balance.debitPaise === balance.creditPaise ? '' : html`<p role="alert">The month's debits and credits differ. Report this: every entry should balance.</p>`}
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
  return c.html(render(branches, branch, month, books, role, istToday(), error), status)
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

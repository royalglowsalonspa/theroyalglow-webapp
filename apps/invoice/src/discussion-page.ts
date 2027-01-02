import { formatDateIN } from '@rgss/business'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { html } from 'hono/html'
import { z } from 'zod'
import { invoiceId } from './contracts'
import type { PortalEnv } from './env'
import { type DiscussionState, discussionEntryAllowed } from './state-machines'

/**
 * Discussions (finance-platform design SM-13): the Owner, Manager, Developer
 * and the branch's CA discuss a record or a general topic of one branch. A
 * record has one discussion per branch; anyone who can see the branch can
 * comment, resolve and reopen. D1 0034 enforces the machine and keeps every
 * entry as written.
 */

export const subjectKinds = [
  'general',
  'invoice',
  'credit_note',
  'refund_request',
  'cash_day',
  'supplier_bill',
  'month',
] as const
export type SubjectKind = (typeof subjectKinds)[number]
type RecordKind = Exclude<SubjectKind, 'general'>

const kindLabels: Record<SubjectKind, string> = {
  general: 'General topic',
  invoice: 'Invoice',
  credit_note: 'Credit note',
  refund_request: 'Refund request',
  cash_day: 'Cash day',
  supplier_bill: 'Supplier bill',
  month: 'Month',
}
const roleLabels = {
  owner: 'Owner',
  manager: 'Manager',
  accountant: 'CA',
  developer: 'Developer',
} as const
type AuthorRole = keyof typeof roleLabels

const uuid = z.uuidv4().transform((id) => id.toLowerCase())
/** A thread id: random (v4) for a general topic, derived (v8) for a record. */
const threadIdParam = z.uuid().transform((id) => id.toLowerCase())
const message = z.string().trim().min(1).max(2000)
const subjectId = z.string().trim().min(1).max(80)
const day = z.iso.date()
const month = z.string().regex(/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/)
const startForm = z.strictObject({
  entryId: uuid,
  topicId: uuid.optional(),
  branch: invoiceId,
  kind: z.enum(subjectKinds),
  subject: subjectId.optional(),
  title: z.string().trim().min(1).max(120),
  body: message,
})
const entryForm = z.strictObject({
  entryId: uuid,
  replyId: uuid.optional(),
  action: z.enum(['comment', 'resolve', 'reopen', 'reopen_and_comment']),
  body: z.string().trim().max(2000).optional(),
})
const listFilters = z.object({
  branch: invoiceId.optional(),
  state: z.enum(['open', 'resolved', 'all']).default('open'),
})

interface ThreadRow {
  thread_id: string
  branch_id: string
  branch_name: string | null
  subject_kind: SubjectKind
  subject_id: string
  title: string
  created_by: string
  created_at: number
  state: DiscussionState
  comment_count: number
  last_activity_at: number
}

interface EntryRow {
  id: string
  seq: number
  kind: 'comment' | 'resolved' | 'reopened'
  author_email: string
  author_role: AuthorRole
  body: string | null
  created_at: number
}

const time = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
})

/** A record's discussion has one id per branch, so starting it twice finds the same thread. */
async function recordThreadId(branch: string, kind: RecordKind, subject: string) {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(`rgss-discussion\n${branch}\n${kind}\n${subject}`),
    ),
  )
  const hex = Array.from(digest.subarray(0, 16), (byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .split('')
  // RFC 9562 layout: version 8 (custom), variant 10.
  hex[12] = '8'
  hex[16] = ((Number.parseInt(hex[16] ?? '0', 16) & 0x3) | 0x8).toString(16)
  const text = hex.join('')
  return `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20, 32)}`
}

/** The record a discussion is about, and where to open it. */
function subjectLink(
  thread: Pick<ThreadRow, 'branch_id' | 'subject_kind' | 'subject_id'>,
  invoiceOfRefund?: string | null,
) {
  const branch = encodeURIComponent(thread.branch_id)
  const subject = encodeURIComponent(thread.subject_id)
  switch (thread.subject_kind) {
    case 'invoice':
      return `/portal/search?booking=${subject}`
    case 'credit_note':
      return `/portal/credit-notes/${subject}/pdf`
    case 'refund_request':
      return invoiceOfRefund ? `/portal/refunds/${encodeURIComponent(invoiceOfRefund)}` : null
    case 'cash_day':
      return `/portal/cash-close?branch=${branch}&day=${subject}`
    case 'supplier_bill':
      return `/portal/expenses/bills/${subject}?branch=${branch}`
    case 'month':
      return `/portal/reports/gst?month=${subject}&branch=${branch}`
    default:
      return null
  }
}

/** Whether this person can see the record (D1 0034 checks again when a thread is started). */
async function recordVisible(
  c: Context<PortalEnv>,
  branch: string,
  kind: RecordKind,
  subject: string,
) {
  const checks: Record<RecordKind, string | null> = {
    invoice: 'SELECT 1 FROM issued_invoice WHERE id = ?3 AND branch_id = ?2',
    credit_note: 'SELECT 1 FROM issued_credit_note WHERE id = ?3 AND branch_id = ?2',
    refund_request: `SELECT 1 FROM invoice_refund_request r JOIN issued_invoice i ON i.id = r.invoice_id
      WHERE r.id = ?3 AND i.branch_id = ?2`,
    supplier_bill: 'SELECT 1 FROM invoice_supplier_bill WHERE id = ?3 AND branch_id = ?2',
    cash_day: null,
    month: null,
  }
  if (kind === 'cash_day' && !day.safeParse(subject).success) return false
  if (kind === 'month' && !month.safeParse(subject).success) return false
  const record = checks[kind]
  const row = await c.env.DB.prepare(`SELECT 1 AS ok WHERE EXISTS (
      SELECT 1 FROM invoice_effective_grant WHERE email = ?1 AND branch_id = ?2)
    ${record ? `AND EXISTS (${record})` : ''}`)
    .bind(c.get('email'), branch, subject)
    .first()
  return row !== null
}

/** The role this person writes in at a branch, or null without access there. */
async function authorRole(c: Context<PortalEnv>, branch: string): Promise<AuthorRole | null> {
  if (c.get('isDeveloper')) return 'developer'
  const grant = await c.env.DB.prepare(
    'SELECT role FROM invoice_effective_grant WHERE email = ?1 AND branch_id = ?2',
  )
    .bind(c.get('email'), branch)
    .first<{ role: 'owner' | 'manager' | 'accountant' }>()
  return grant?.role ?? null
}

function appendEntry(
  c: Context<PortalEnv>,
  entry: {
    id: string
    threadId: string
    kind: EntryRow['kind']
    role: AuthorRole
    body: string | null
    at: number
  },
) {
  return c.env.DB.prepare(`INSERT INTO invoice_discussion_entry (id, thread_id, seq, kind, author_email,
      author_role, body, created_at)
    SELECT ?1, ?2, COALESCE(MAX(seq), 0) + 1, ?3, ?4, ?5, ?6, ?7
    FROM invoice_discussion_entry WHERE thread_id = ?2
    ON CONFLICT(id) DO NOTHING`).bind(
    entry.id,
    entry.threadId,
    entry.kind,
    c.get('email'),
    entry.role,
    entry.body,
    entry.at,
  )
}

const refusedByMachine = (error: unknown) => String(error).includes('state_machine:')

const page = (
  title: string,
  content: ReturnType<typeof html>,
) => html`<!doctype html><html lang="en">
  <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="stylesheet" href="/portal/styles.css"><title>${title} · Royal Glow</title></head>
  <body><main class="dashboard"><nav aria-label="Invoice portal"><a href="/portal/home">Dashboard</a>
  <a href="/portal/discussions">Discussions</a></nav>
  <h1>${title}</h1>${content}</main></body></html>`

export const discussionRoutes = new Hono<PortalEnv>()

discussionRoutes.use('*', async (c, next) => {
  if (c.req.method === 'POST') {
    if (c.req.header('origin') !== new URL(c.req.url).origin)
      return c.text('Same-origin form required.', 403)
    if (c.req.header('content-type')?.split(';')[0] !== 'application/x-www-form-urlencoded')
      return c.text('Expected a discussion form.', 415)
  }
  await next()
})

const threadColumns = `s.thread_id, s.branch_id, b.name AS branch_name, s.subject_kind, s.subject_id,
  s.title, s.created_by, s.created_at, s.state, s.comment_count, s.last_activity_at`

discussionRoutes.get('/', async (c) => {
  const filters = listFilters.safeParse({
    branch: c.req.query('branch') || undefined,
    state: c.req.query('state') || undefined,
  })
  if (!filters.success) return c.text('Choose a valid branch and state.', 400)
  const { branch, state } = filters.data
  const email = c.get('email')
  const [{ results: branches }, { results: threads }] = await Promise.all([
    c.env.DB.prepare(`SELECT g.branch_id, b.name FROM invoice_effective_grant g
      LEFT JOIN invoice_access_branch b ON b.branch_id = g.branch_id
      WHERE g.email = ?1 ORDER BY coalesce(b.name, g.branch_id)`)
      .bind(email)
      .all<{ branch_id: string; name: string | null }>(),
    c.env.DB.prepare(`SELECT ${threadColumns}
      FROM invoice_discussion_state s
      JOIN invoice_effective_grant g ON g.branch_id = s.branch_id AND g.email = ?1
      LEFT JOIN invoice_access_branch b ON b.branch_id = s.branch_id
      WHERE (?2 IS NULL OR s.branch_id = ?2) AND (?3 = 'all' OR s.state = ?3)
      ORDER BY s.last_activity_at DESC, s.thread_id LIMIT 100`)
      .bind(email, branch ?? null, state)
      .all<ThreadRow>(),
  ])
  if (branch && !branches.some((entry) => entry.branch_id === branch)) return c.notFound()
  return c.html(
    page(
      'Discussions',
      html`
    <p class="dashboard-note">Questions and answers between the branch Owner, Manager, Developer and CA, about a record or a general topic. Everyone at the branch can reply, resolve and reopen; nothing written is ever edited or deleted.</p>
    <form method="get" class="dashboard-filters">
      <label>Branch <select name="branch"><option value="">All assigned branches</option>
        ${branches.map((entry) => html`<option value="${entry.branch_id}" ${entry.branch_id === branch ? 'selected' : ''}>${entry.name ?? entry.branch_id}</option>`)}
      </select></label>
      <label>Show <select name="state">
        ${(['open', 'resolved', 'all'] as const).map((value) => html`<option value="${value}" ${value === state ? 'selected' : ''}>${{ open: 'Open', resolved: 'Resolved', all: 'All' }[value]}</option>`)}
      </select></label>
      <button type="submit">Apply</button>
    </form>
    ${
      threads.length
        ? html`<ul>${threads.map(
            (thread) => html`<li>
          <a href="/portal/discussions/${thread.thread_id}">${thread.title}</a>
          <small>${kindLabels[thread.subject_kind]} · ${thread.branch_name ?? thread.branch_id} · ${thread.state === 'open' ? 'Open' : 'Resolved'} · ${thread.comment_count} ${thread.comment_count === 1 ? 'message' : 'messages'} · ${time.format(thread.last_activity_at)} IST</small>
        </li>`,
          )}</ul>`
        : html`<p>No discussions in this selection.</p>`
    }
    <h2>Start a general topic</h2>
    <form method="post" class="close-review-form">
      <input type="hidden" name="entryId" value="${crypto.randomUUID()}">
      <input type="hidden" name="topicId" value="${crypto.randomUUID()}">
      <input type="hidden" name="kind" value="general">
      <label>Branch <select name="branch" required>
        ${branches.map((entry) => html`<option value="${entry.branch_id}" ${entry.branch_id === branch ? 'selected' : ''}>${entry.name ?? entry.branch_id}</option>`)}
      </select></label>
      <label>Topic <input name="title" maxlength="120" required></label>
      <label>Message <textarea name="body" maxlength="2000" required></textarea></label>
      <button>Start topic</button>
    </form>`,
    ),
  )
})

// A record's discussion: open it, or offer to start it.
discussionRoutes.get('/about/:kind/:subject', async (c) => {
  const kind = z.enum(subjectKinds).exclude(['general']).safeParse(c.req.param('kind'))
  const subject = subjectId.safeParse(c.req.param('subject'))
  const branch = invoiceId.safeParse(c.req.query('branch'))
  if (!kind.success || !subject.success || !branch.success) return c.notFound()
  if (!(await recordVisible(c, branch.data, kind.data, subject.data))) return c.notFound()
  const threadId = await recordThreadId(branch.data, kind.data, subject.data)
  const existing = await c.env.DB.prepare('SELECT 1 FROM invoice_discussion_thread WHERE id = ?1')
    .bind(threadId)
    .first()
  if (existing) return c.redirect(`/portal/discussions/${threadId}`, 303)
  const label = `${kindLabels[kind.data]} ${subject.data}`
  return c.html(
    page(
      `Discuss ${label}`,
      html`
    <p class="dashboard-note">Start the discussion of this record. Everyone at the branch, the CA included, can read and reply.</p>
    <form method="post" action="/portal/discussions" class="close-review-form">
      <input type="hidden" name="entryId" value="${crypto.randomUUID()}">
      <input type="hidden" name="branch" value="${branch.data}">
      <input type="hidden" name="kind" value="${kind.data}">
      <input type="hidden" name="subject" value="${subject.data}">
      <label>Topic <input name="title" maxlength="120" required value="${label.slice(0, 120)}"></label>
      <label>Message <textarea name="body" maxlength="2000" required></textarea></label>
      <button>Start discussion</button>
    </form>`,
    ),
  )
})

const maxForm = bodyLimit({ maxSize: 12_288 })

discussionRoutes.post('/', maxForm, async (c) => {
  const input = startForm.safeParse(await c.req.parseBody().catch(() => null))
  if (!input.success) return c.text('Enter a topic and a message.', 400)
  const { entryId, topicId, branch, kind, subject, title, body } = input.data
  const role = await authorRole(c, branch)
  if (!role) return c.notFound()
  let threadId: string
  let subjectValue: string
  if (kind === 'general') {
    if (!topicId) return c.text('Open the topic form again.', 400)
    threadId = topicId
    subjectValue = topicId
  } else {
    if (!subject || !(await recordVisible(c, branch, kind, subject))) return c.notFound()
    threadId = await recordThreadId(branch, kind, subject)
    subjectValue = subject
  }
  const now = Date.now()
  try {
    // Starting a record's discussion that someone else just started adds this
    // message to it instead: the thread id is the record's.
    await c.env.DB.batch([
      c.env.DB.prepare(`INSERT INTO invoice_discussion_thread (id, branch_id, subject_kind,
          subject_id, title, created_by, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
        ON CONFLICT DO NOTHING`).bind(
        threadId,
        branch,
        kind,
        subjectValue,
        title,
        c.get('email'),
        now,
      ),
      appendEntry(c, { id: entryId, threadId, kind: 'comment', role, body, at: now }),
    ])
  } catch (error) {
    if (!refusedByMachine(error)) throw error
    return c.text(
      'This discussion is resolved, or the record is no longer yours to discuss. Reopen it to reply.',
      409,
    )
  }
  return c.redirect(`/portal/discussions/${threadId}`, 303)
})

async function visibleThread(c: Context<PortalEnv>, threadId: string) {
  return c.env.DB.prepare(`SELECT ${threadColumns},
      (SELECT r.invoice_id FROM invoice_refund_request r WHERE s.subject_kind = 'refund_request'
        AND r.id = s.subject_id) AS refund_invoice_id
    FROM invoice_discussion_state s
    JOIN invoice_effective_grant g ON g.branch_id = s.branch_id AND g.email = ?1
    LEFT JOIN invoice_access_branch b ON b.branch_id = s.branch_id
    WHERE s.thread_id = ?2`)
    .bind(c.get('email'), threadId)
    .first<ThreadRow & { refund_invoice_id: string | null }>()
}

discussionRoutes.get('/:threadId', async (c) => {
  const id = threadIdParam.safeParse(c.req.param('threadId'))
  if (!id.success) return c.notFound()
  const thread = await visibleThread(c, id.data)
  if (!thread) return c.notFound()
  const { results: entries } = await c.env.DB.prepare(`SELECT id, seq, kind, author_email,
      author_role, body, created_at FROM invoice_discussion_entry WHERE thread_id = ?1 ORDER BY seq
      LIMIT 500`)
    .bind(thread.thread_id)
    .all<EntryRow>()
  const link = subjectLink(thread, thread.refund_invoice_id)
  const allowed = discussionEntryAllowed[thread.state]
  const ids = html`<input type="hidden" name="entryId" value="${crypto.randomUUID()}">`
  const path = `/portal/discussions/${thread.thread_id}/entries`
  return c.html(
    page(
      thread.title,
      html`
    <p>${kindLabels[thread.subject_kind]}${thread.subject_kind === 'general' ? '' : html` · ${link ? html`<a href="${link}">${thread.subject_id}</a>` : thread.subject_id}`}
      · ${thread.branch_name ?? thread.branch_id} · <strong>${thread.state === 'open' ? 'Open' : 'Resolved'}</strong></p>
    <ol class="discussion">${entries.map(
      (entry) => html`<li>
      <p class="dashboard-note"><strong>${entry.author_email}</strong> (${roleLabels[entry.author_role]}) · ${time.format(entry.created_at)} IST${
        entry.kind === 'resolved'
          ? ' · marked resolved'
          : entry.kind === 'reopened'
            ? ' · reopened'
            : ''
      }</p>
      ${entry.body ? html`<p class="close-review-note">${entry.body}</p>` : ''}
    </li>`,
    )}</ol>
    ${
      allowed.includes('comment')
        ? html`
    <form method="post" action="${path}" class="close-review-form">${ids}
      <label>Reply <textarea name="body" maxlength="2000" required></textarea></label>
      <button name="action" value="comment">Send reply</button>
    </form>
    <form method="post" action="${path}">${html`<input type="hidden" name="entryId" value="${crypto.randomUUID()}">`}
      <button name="action" value="resolve">Mark resolved</button>
    </form>`
        : html`
    <form method="post" action="${path}" class="close-review-form">${ids}
      <input type="hidden" name="replyId" value="${crypto.randomUUID()}">
      <label>Reply (reopens the discussion) <textarea name="body" maxlength="2000"></textarea></label>
      <button name="action" value="reopen_and_comment">Reopen and reply</button>
      <button name="action" value="reopen">Reopen</button>
    </form>`
    }
    <p class="dashboard-note">Started ${formatDateIN(new Date(thread.created_at))} by ${thread.created_by}.</p>`,
    ),
  )
})

discussionRoutes.post('/:threadId/entries', maxForm, async (c) => {
  const id = threadIdParam.safeParse(c.req.param('threadId'))
  if (!id.success) return c.notFound()
  const thread = await visibleThread(c, id.data)
  if (!thread) return c.notFound()
  const input = entryForm.safeParse(await c.req.parseBody().catch(() => null))
  if (!input.success) return c.text('Open the discussion again.', 400)
  const { entryId, replyId, action, body } = input.data
  const role = await authorRole(c, thread.branch_id)
  if (!role) return c.notFound()
  const text = body ? message.safeParse(body) : null
  if ((action === 'comment' || action === 'reopen_and_comment') && !text?.success) {
    return c.text('Write a reply.', 400)
  }
  if (action === 'reopen_and_comment' && !replyId) return c.text('Open the discussion again.', 400)
  const now = Date.now()
  const threadId = thread.thread_id
  const entries =
    action === 'comment'
      ? [
          appendEntry(c, {
            id: entryId,
            threadId,
            kind: 'comment',
            role,
            body: text?.data ?? null,
            at: now,
          }),
        ]
      : action === 'resolve'
        ? [appendEntry(c, { id: entryId, threadId, kind: 'resolved', role, body: null, at: now })]
        : action === 'reopen'
          ? [appendEntry(c, { id: entryId, threadId, kind: 'reopened', role, body: null, at: now })]
          : [
              appendEntry(c, {
                id: entryId,
                threadId,
                kind: 'reopened',
                role,
                body: null,
                at: now,
              }),
              appendEntry(c, {
                id: replyId ?? entryId,
                threadId,
                kind: 'comment',
                role,
                body: text?.data ?? null,
                at: now,
              }),
            ]
  try {
    await c.env.DB.batch(entries)
  } catch (error) {
    if (!refusedByMachine(error)) throw error
    return c.text('The discussion changed. Reload it to see its state.', 409)
  }
  return c.redirect(`/portal/discussions/${threadId}`, 303)
})

/** A link to discuss a record, for the pages that show one. */
export function discussLink(kind: RecordKind, subject: string, branch: string) {
  return `/portal/discussions/about/${kind}/${encodeURIComponent(subject)}?branch=${encodeURIComponent(branch)}`
}

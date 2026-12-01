import type { InvoiceEnv } from './env'
import type { MonthCloseState } from './state-machines'

/**
 * A branch's month close (finance-platform design SM-8, D1 0035). The state is
 * the latest event; D1 refuses an event the machine doesn't list, and every
 * record dated inside a closed month.
 */

export interface MonthClose {
  state: MonthCloseState
  /** The latest event, when there is one. */
  latest: {
    kind: 'closed' | 'reopened'
    actor: string
    recordedAt: number
    reason: string | null
    draftVersion: number | null
  } | null
  /**
   * The latest draft: whether its latest feedback is the CA's sign-off, and how
   * many of the month's documents arrived after it was saved (null when it was
   * saved before drafts counted them). A month closes on it only when signed
   * off with none missing.
   */
  latestDraft: { id: string; version: number; signedOff: boolean; missing: number | null } | null
  /** Invoices and credit notes of a closed month that arrived after its close. */
  lateDocuments: {
    kind: 'invoice' | 'credit_note'
    id: string
    number: string
    receivedAt: number | null
  }[]
}

const monthDocuments = (table: 'issued_invoice' | 'issued_credit_note') =>
  `(SELECT COUNT(*) FROM ${table} AS doc WHERE doc.branch_id = d.branch_id
    AND strftime('%Y-%m', doc.issued_at, '+330 minutes') = d.month)`

const readable = `EXISTS (SELECT 1 FROM invoice_effective_grant
  WHERE email = ?1 AND branch_id = ?2 AND role IN ('owner', 'manager', 'accountant'))`

export async function readMonthClose(
  env: InvoiceEnv,
  email: string,
  branch: string,
  month: string,
): Promise<MonthClose | null> {
  const [allowed, latest, draft, late] = await env.DB.batch([
    env.DB.prepare(`SELECT 1 AS ok WHERE ${readable}`).bind(email, branch),
    env.DB.prepare(`SELECT e.kind, e.actor_email AS actor, e.recorded_at AS recordedAt, e.reason,
        d.version AS draftVersion
      FROM invoice_month_close_event e LEFT JOIN invoice_monthly_close_draft d ON d.id = e.draft_id
      WHERE e.branch_id = ?2 AND e.month = ?3 AND ${readable}
      ORDER BY e.seq DESC LIMIT 1`).bind(email, branch, month),
    env.DB.prepare(`SELECT d.id, d.version,
        COALESCE((SELECT r.outcome FROM invoice_monthly_close_review r
          WHERE r.draft_id = d.id AND r.sha256 = d.sha256
          ORDER BY r.recorded_at DESC, r.id DESC LIMIT 1) = 'reviewed', 0) AS signedOff,
        CASE WHEN d.invoice_count IS NULL THEN NULL
          ELSE ${monthDocuments('issued_invoice')} - d.invoice_count
            + ${monthDocuments('issued_credit_note')} - d.credit_note_count END AS missing
      FROM invoice_monthly_close_draft d
      WHERE d.branch_id = ?2 AND d.month = ?3 AND ${readable}
      ORDER BY d.version DESC LIMIT 1`).bind(email, branch, month),
    env.DB.prepare(`SELECT kind, document_id AS id, number, received_at AS receivedAt
      FROM invoice_month_close_late_document
      WHERE branch_id = ?2 AND month = ?3 AND ${readable}
      ORDER BY received_at DESC LIMIT 50`).bind(email, branch, month),
  ])
  if (!allowed?.results.length) return null
  const event = latest?.results[0] as MonthClose['latest'] | undefined
  const saved = draft?.results[0] as
    | { id: string; version: number; signedOff: number; missing: number | null }
    | undefined
  return {
    state: event?.kind === 'closed' ? 'closed' : 'open',
    latest: event ?? null,
    latestDraft: saved ? { ...saved, signedOff: saved.signedOff === 1 } : null,
    lateDocuments: (late?.results ?? []) as MonthClose['lateDocuments'],
  }
}

/** Close (on the latest signed-off draft) or reopen (with a reason) a branch's month. */
export function monthCloseEventStatement(
  env: InvoiceEnv,
  event: {
    id: string
    email: string
    branch: string
    month: string
    kind: 'closed' | 'reopened'
    draftId: string | null
    reason: string | null
  },
) {
  // A close records the portal's latest documents in the same statement, so
  // whatever of the month arrives later is listed as late (D1 0035).
  return env.DB.prepare(`INSERT INTO invoice_month_close_event (id, branch_id, month, seq, kind,
      draft_id, reason, actor_email, recorded_at, invoice_watermark, credit_note_watermark)
    SELECT ?1, ?2, ?3, COALESCE(MAX(seq), 0) + 1, ?4, ?5, ?6, ?7, ?8,
      CASE ?4 WHEN 'closed' THEN (SELECT COALESCE(MAX(rowid), 0) FROM issued_invoice) END,
      CASE ?4 WHEN 'closed' THEN (SELECT COALESCE(MAX(rowid), 0) FROM issued_credit_note) END
    FROM invoice_month_close_event WHERE branch_id = ?2 AND month = ?3
    ON CONFLICT(id) DO NOTHING`).bind(
    event.id,
    event.branch,
    event.month,
    event.kind,
    event.draftId,
    event.reason,
    event.email,
    Date.now(),
  )
}

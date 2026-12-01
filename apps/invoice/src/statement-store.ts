import { snapshotHash } from './contracts'
import type { InvoiceEnv } from './env'
import type { StatementEntry } from './statement-csv'

type ImportReceipt = {
  id: string
  account: string
  digest: string
  rowCount: number
  importedBy: string
  importedAt: number
}

const receiptColumns = `id, account, digest, row_count AS rowCount,
  imported_by AS importedBy, imported_at AS importedAt`
const branchGrant = 'SELECT 1 FROM invoice_effective_grant WHERE email = ?1 AND branch_id = ?2'
const canRead = `EXISTS (${branchGrant} AND role IN ('owner', 'manager', 'accountant'))`
const canImport = `EXISTS (${branchGrant} AND role IN ('owner', 'manager'))`

export function statementDigest(branch: string, account: string, entries: StatementEntry[]) {
  const rows = entries.slice().sort((a, b) => (a.reference < b.reference ? -1 : 1))
  return snapshotHash(JSON.stringify([branch, account, rows]))
}

export async function readStatementHistory(
  env: InvoiceEnv,
  email: string,
  branch: string,
  before: string | undefined,
) {
  const { results } = await env.DB.prepare(`
    SELECT ${receiptColumns} FROM invoice_statement_import
    WHERE branch_id = ?2 AND ${canRead}
      AND (?3 IS NULL OR (imported_at, id) < (
        SELECT imported_at, id FROM invoice_statement_import WHERE branch_id = ?2 AND id = ?3
      ))
    ORDER BY imported_at DESC, id DESC LIMIT 26
  `)
    .bind(email, branch, before ?? null)
    .all<ImportReceipt>()
  const imports = results.slice(0, 25)
  return { imports, next: results.length > 25 ? imports.at(-1)?.id : undefined }
}

export type MatchKind = 'cash_deposit' | 'supplier_payment' | 'refund_payout'

/** A record a statement line is, or can be, matched to (SM-11). */
export type MatchTarget = {
  kind: MatchKind
  id: string
  label: string
  datedOn: string
  /** A deposit's cash-close day. */
  cashDay: string | null
}

export type StatementLine = StatementEntry & {
  account: string
  /** The line's active match, if any. */
  match: (MatchTarget & { matchId: string; matchedBy: string; matchedAt: number }) | null
  /** Records it could be matched to; the exact deposit (reference, date, amount) first. */
  candidates: (MatchTarget & { exact: boolean })[]
}

const MAX_CANDIDATES = 5

export async function readStatementImport(
  env: InvoiceEnv,
  email: string,
  branch: string,
  id: string,
) {
  const receipt = await env.DB.prepare(`
    SELECT ${receiptColumns} FROM invoice_statement_import
    WHERE branch_id = ?2 AND id = ?3 AND ${canRead}
  `)
    .bind(email, branch, id)
    .first<ImportReceipt>()
  if (!receipt) return null
  type LineRow = StatementEntry & {
    account: string
    matchId: string | null
    kind: MatchKind | null
    targetId: string | null
    matchedBy: string | null
    matchedAt: number | null
    label: string | null
    datedOn: string | null
    cashDay: string | null
  }
  type CandidateRow = {
    reference: string
    kind: MatchKind
    targetId: string
    label: string
    datedOn: string
    cashDay: string | null
    exact: number
  }
  const activeLine = `m.branch_id = entry.branch_id AND m.account = entry.account
    AND m.reference = entry.reference AND m.unmatched_at IS NULL`
  const [lines, candidates] = await env.DB.batch<LineRow | CandidateRow>([
    env.DB.prepare(`
      SELECT entry.posted_on AS postedOn, entry.reference, entry.direction,
        entry.amount_paise AS amountPaise, entry.account,
        m.id AS matchId, m.target_kind AS kind, m.target_id AS targetId, m.matched_by AS matchedBy,
        m.matched_at AS matchedAt, t.label, t.dated_on AS datedOn, t.cash_day AS cashDay
      FROM invoice_statement_entry AS entry
      LEFT JOIN invoice_statement_match AS m ON ${activeLine}
      LEFT JOIN invoice_statement_match_target AS t ON t.target_kind = m.target_kind
        AND t.target_id = m.target_id
      WHERE entry.branch_id = ?2 AND entry.import_id = ?3 AND ${canRead}
      ORDER BY entry.posted_on, entry.reference LIMIT 100
    `).bind(email, branch, id),
    env.DB.prepare(`
      SELECT entry.reference, t.target_kind AS kind, t.target_id AS targetId, t.label,
        t.dated_on AS datedOn, t.cash_day AS cashDay,
        (t.target_kind = 'cash_deposit' AND t.label = entry.reference
          AND t.dated_on = entry.posted_on) AS exact
      FROM invoice_statement_entry AS entry
      JOIN invoice_statement_match_target AS t ON t.branch_id = entry.branch_id
        AND t.direction = entry.direction AND t.amount_paise = entry.amount_paise
        AND t.dated_on <= entry.posted_on AND (t.source IS NULL OR t.source = ?4)
      WHERE entry.branch_id = ?2 AND entry.import_id = ?3 AND ${canRead}
        AND NOT EXISTS (SELECT 1 FROM invoice_statement_match AS m WHERE ${activeLine})
        AND NOT EXISTS (SELECT 1 FROM invoice_statement_match AS m
          WHERE m.target_kind = t.target_kind AND m.target_id = t.target_id AND m.unmatched_at IS NULL)
      ORDER BY entry.reference, exact DESC, t.dated_on DESC LIMIT 600
    `).bind(email, branch, id, env.BILLING_SOURCE),
  ])
  const byLine = new Map<string, StatementLine['candidates']>()
  for (const row of (candidates?.results ?? []) as CandidateRow[]) {
    const list = byLine.get(row.reference) ?? []
    if (list.length < MAX_CANDIDATES) {
      list.push({
        kind: row.kind,
        id: row.targetId,
        label: row.label,
        datedOn: row.datedOn,
        cashDay: row.cashDay,
        exact: row.exact === 1,
      })
    }
    byLine.set(row.reference, list)
  }
  const entries = ((lines?.results ?? []) as LineRow[]).map(
    ({ matchId, kind, targetId, matchedBy, matchedAt, label, datedOn, cashDay, ...entry }) => ({
      ...entry,
      match:
        matchId && kind && targetId && matchedBy && matchedAt !== null
          ? {
              matchId,
              kind,
              id: targetId,
              label: label ?? targetId,
              datedOn: datedOn ?? '',
              cashDay,
              matchedBy,
              matchedAt,
            }
          : null,
      candidates: byLine.get(entry.reference) ?? [],
    }),
  )
  return entries.length === receipt.rowCount ? { receipt, entries } : null
}

/** Match a statement line to a record (SM-11). D1 0037 checks the fit and the month. */
export async function matchStatementLine(
  env: InvoiceEnv,
  input: {
    id: string
    email: string
    branch: string
    account: string
    reference: string
    kind: MatchKind
    targetId: string
  },
): Promise<'matched' | 'replay' | 'taken' | 'forbidden'> {
  const { id, email, branch, account, reference, kind, targetId } = input
  const [write, existing] = await env.DB.batch<{ id: string }>([
    env.DB.prepare(`
      INSERT INTO invoice_statement_match (id, branch_id, account, reference, target_kind,
        target_id, matched_by, matched_at)
      SELECT ?3, ?2, ?4, ?5, ?6, ?7, ?1, ?8
      WHERE ${canImport}
        AND NOT EXISTS (SELECT 1 FROM invoice_statement_match WHERE id = ?3)
        AND NOT EXISTS (SELECT 1 FROM invoice_statement_match WHERE branch_id = ?2 AND account = ?4
          AND reference = ?5 AND unmatched_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM invoice_statement_match WHERE target_kind = ?6
          AND target_id = ?7 AND unmatched_at IS NULL)
    `).bind(email, branch, id, account, reference, kind, targetId, Date.now()),
    env.DB.prepare(`
      SELECT id FROM invoice_statement_match WHERE id = ?1 AND branch_id = ?2 AND account = ?3
        AND reference = ?4 AND target_kind = ?5 AND target_id = ?6 AND matched_by = ?7
    `).bind(id, branch, account, reference, kind, targetId, email),
  ])
  if (write?.meta.changes) return 'matched'
  if (existing?.results.length) return 'replay'
  const allowed = await env.DB.prepare(`SELECT 1 AS ok WHERE ${canImport}`)
    .bind(email, branch)
    .first()
  return allowed ? 'taken' : 'forbidden'
}

/** End a statement line's active match, with a reason (SM-11). */
export async function unmatchStatementLine(
  env: InvoiceEnv,
  input: { email: string; branch: string; matchId: string; reason: string },
): Promise<'unmatched' | 'missing' | 'forbidden'> {
  const { email, branch, matchId, reason } = input
  const allowed = await env.DB.prepare(`SELECT 1 AS ok WHERE ${canImport}`)
    .bind(email, branch)
    .first()
  if (!allowed) return 'forbidden'
  const write = await env.DB.prepare(`
    UPDATE invoice_statement_match SET unmatched_by = ?1, unmatched_at = ?4, unmatch_reason = ?5
    WHERE id = ?3 AND branch_id = ?2 AND unmatched_at IS NULL AND ${canImport}
  `)
    .bind(email, branch, matchId, Date.now(), reason)
    .run()
  return write.meta.changes ? 'unmatched' : 'missing'
}

type ImportStatus = { id: string } | { error: 'forbidden' | 'reference-used' }

export async function saveStatementImport(
  env: InvoiceEnv,
  input: {
    email: string
    branch: string
    account: string
    digest: string
    entries: StatementEntry[]
  },
): Promise<ImportStatus> {
  const { email, branch, account, digest, entries } = input
  const id = crypto.randomUUID()
  const values = [email, branch, account, id, digest, JSON.stringify(entries)]
  const receipt = 'branch_id = ?2 AND account = ?3 AND digest = ?5'
  // D1 executes the receipt, entries, and decision together or rolls the batch back.
  const [, , decision] = await env.DB.batch<{ allowed: number; id: string | null }>([
    env.DB.prepare(`
      INSERT INTO invoice_statement_import (id, branch_id, account, digest, row_count, imported_by, imported_at)
      SELECT ?4, ?2, ?3, ?5, ?7, ?1, ?8 WHERE ${canImport}
        AND NOT EXISTS (
          SELECT 1 FROM json_each(?6) AS row
          JOIN invoice_statement_entry AS previous ON previous.branch_id = ?2 AND previous.account = ?3
            AND previous.reference = row.value ->> '$.reference'
        )
      ON CONFLICT DO NOTHING
    `).bind(...values, entries.length, Date.now()),
    env.DB.prepare(`
      INSERT INTO invoice_statement_entry (import_id, branch_id, account, reference, posted_on, direction, amount_paise)
      SELECT ?4, ?2, ?3, row.value ->> '$.reference', row.value ->> '$.postedOn',
        row.value ->> '$.direction', row.value ->> '$.amountPaise'
      FROM json_each(?6) AS row
      WHERE ${canImport} AND EXISTS (SELECT 1 FROM invoice_statement_import WHERE id = ?4 AND ${receipt})
    `).bind(...values),
    env.DB.prepare(`
      SELECT (${canImport}) AS allowed,
        (SELECT id FROM invoice_statement_import WHERE ${receipt} AND ${canImport}) AS id
    `).bind(...values.slice(0, 5)),
  ])
  const result = decision?.results[0]
  if (!result) throw new Error('Statement import decision missing')
  if (!result.allowed) return { error: 'forbidden' }
  return result.id ? { id: result.id } : { error: 'reference-used' }
}

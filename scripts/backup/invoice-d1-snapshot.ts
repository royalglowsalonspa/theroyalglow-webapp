/**
 * A logical snapshot of the invoice portal's D1 database, read through the D1
 * query API with a read-only token (Account → D1 → Read). The export API is not
 * used: it needs broader permission and blocks the database while it runs.
 *
 * Writes to OUT_DIR:
 *   schema.json    every sqlite_master entry with SQL, in creation order
 *   rows.jsonl     one [table, rowid, row] line per row, tables in creation
 *                  order, rows in rowid order (month close watermarks are
 *                  rowids, so a restore keeps them)
 *   counts.json    rows per table
 *
 * The copy is consistent when nothing writes during it: the workflow runs at
 * 02:15 IST, and the counts read before and after must agree. A row written
 * mid-copy makes them differ, and the run fails rather than keep a torn copy.
 * invoice-d1-restore-check.ts proves the files restore.
 *
 * Usage (Node 24): INVOICE_D1_ACCOUNT_ID=… INVOICE_D1_DATABASE_ID=…
 *   INVOICE_BACKUP_D1_TOKEN=… OUT_DIR=… node scripts/backup/invoice-d1-snapshot.ts
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export type Row = Record<string, string | number | null>
export type Query = (sql: string, params?: (string | number)[]) => Promise<Row[]>

const PAGE = 500
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`

/** Read every table, page by page in rowid order, and check nothing moved meanwhile. */
export async function takeSnapshot(query: Query) {
  const schema = await query(`
    SELECT type, name, tbl_name, sql FROM sqlite_master
    WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'
    ORDER BY rowid`)
  const tables = schema.filter((entry) => entry.type === 'table').map((entry) => String(entry.name))
  if (!tables.includes('issued_invoice') || !tables.includes('d1_migrations')) {
    throw new Error('Not the invoice portal database: issued_invoice or d1_migrations is missing')
  }
  for (const entry of schema) {
    if (entry.type === 'table' && /WITHOUT\s+ROWID/i.test(String(entry.sql))) {
      throw new Error(`${entry.name} is a WITHOUT ROWID table; this snapshot keeps rowids`)
    }
  }
  const counts = async () => {
    const result: Record<string, number> = {}
    for (const table of tables) {
      const [row] = await query(`SELECT COUNT(*) AS n FROM ${quote(table)}`)
      result[table] = Number(row?.n ?? 0)
    }
    return result
  }

  const before = await counts()
  const lines: string[] = []
  const copied: Record<string, number> = {}
  for (const table of tables) {
    let after = -1
    for (;;) {
      const page = await query(
        `SELECT rowid AS "__rowid__", * FROM ${quote(table)} WHERE rowid > ?1 ORDER BY rowid LIMIT ${PAGE}`,
        [after],
      )
      for (const { __rowid__: rowid, ...row } of page) {
        for (const [column, value] of Object.entries(row)) {
          if (value !== null && typeof value === 'object') {
            throw new Error(
              `${table}.${column} holds a non-scalar value; extend the snapshot first`,
            )
          }
        }
        lines.push(JSON.stringify([table, rowid, row]))
        copied[table] = (copied[table] ?? 0) + 1
        after = Number(rowid)
      }
      if (page.length < PAGE) break
    }
  }
  const afterCounts = await counts()
  const moved = tables.filter(
    (table) => before[table] !== afterCounts[table] || (copied[table] ?? 0) !== before[table],
  )
  if (moved.length)
    throw new Error(`Rows changed during the copy in ${moved.join(', ')}; run again`)
  return { schema, lines, counts: before }
}

/** The D1 query API with retries on throttling and server errors. */
export function d1Query(account: string, database: string, token: string): Query {
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${database}/query`
  return async (sql, params = []) => {
    for (let attempt = 1; ; attempt++) {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ sql, params }),
      })
      const body = (await response.json().catch(() => null)) as {
        success?: boolean
        result?: { results?: Row[]; success?: boolean }[]
        errors?: { code: number; message: string }[]
      } | null
      const result = body?.result?.[0]
      if (response.ok && body?.success && result?.success !== false) return result?.results ?? []
      if (!(response.status === 429 || response.status >= 500) || attempt >= 4) {
        const reason = body?.errors?.map((error) => `${error.code} ${error.message}`).join('; ')
        throw new Error(`D1 query failed (HTTP ${response.status}${reason ? `: ${reason}` : ''})`)
      }
      await new Promise((resolve) => setTimeout(resolve, 2 ** attempt * 1_000))
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const required = (name: string) => {
    const value = process.env[name]?.trim()
    if (!value) throw new Error(`${name} is required`)
    return value
  }
  const account = required('INVOICE_D1_ACCOUNT_ID')
  const database = required('INVOICE_D1_DATABASE_ID')
  const out = required('OUT_DIR')
  if (!/^[a-f0-9]{32}$/.test(account)) {
    throw new Error('INVOICE_D1_ACCOUNT_ID must be a 32-character account ID')
  }
  if (!/^[0-9a-f-]{36}$/.test(database)) {
    throw new Error('INVOICE_D1_DATABASE_ID must be the D1 database UUID')
  }
  const { schema, lines, counts } = await takeSnapshot(
    d1Query(account, database, required('INVOICE_BACKUP_D1_TOKEN')),
  )
  await mkdir(out, { recursive: true })
  await writeFile(join(out, 'schema.json'), `${JSON.stringify(schema, null, 2)}\n`)
  await writeFile(join(out, 'rows.jsonl'), lines.length ? `${lines.join('\n')}\n` : '')
  await writeFile(join(out, 'counts.json'), `${JSON.stringify(counts, null, 2)}\n`)
  console.log(`Copied ${lines.length} rows from ${Object.keys(counts).length} tables.`)
}

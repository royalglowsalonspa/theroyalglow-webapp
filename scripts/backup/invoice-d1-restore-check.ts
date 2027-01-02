/**
 * Restores an invoice portal D1 snapshot (invoice-d1-snapshot.ts) into an
 * empty SQLite database and proves it is whole: tables first, rows with their
 * original rowids, then indexes, views and triggers (so no trigger fires on
 * the restored rows), then the integrity and foreign-key checks, the row
 * counts, and the migration history against this checkout.
 *
 * Usage (Node 24): node scripts/backup/invoice-d1-restore-check.ts <snapshot dir> [restored.sqlite]
 * Without a second argument the database is in memory.
 */
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

export type SchemaEntry = { type: string; name: string; tbl_name: string; sql: string }
export type Snapshot = {
  schema: SchemaEntry[]
  /** [table, rowid, row] */
  rows: [string, number, Record<string, string | number | null>][]
  counts: Record<string, number>
}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`

/** Restore into `db` (empty) and list what doesn't hold; an empty list means whole. */
export function restoreSnapshot(db: DatabaseSync, snapshot: Snapshot, migrations: string[]) {
  db.exec('PRAGMA foreign_keys = OFF')
  for (const entry of snapshot.schema.filter((item) => item.type === 'table')) db.exec(entry.sql)
  const inserts = new Map<string, ReturnType<DatabaseSync['prepare']>>()
  db.exec('BEGIN')
  for (const [table, rowid, row] of snapshot.rows) {
    const columns = Object.keys(row)
    const key = `${table}\u0000${columns.join('\u0000')}`
    let insert = inserts.get(key)
    if (!insert) {
      insert = db.prepare(
        `INSERT INTO ${quote(table)} (rowid, ${columns.map(quote).join(', ')}) VALUES (?${', ?'.repeat(columns.length)})`,
      )
      inserts.set(key, insert)
    }
    insert.run(rowid, ...Object.values(row))
  }
  db.exec('COMMIT')
  for (const entry of snapshot.schema.filter((item) => item.type !== 'table')) db.exec(entry.sql)

  const problems: string[] = []
  const integrity = db.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[]
  if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') {
    problems.push(`integrity_check: ${JSON.stringify(integrity.slice(0, 5))}`)
  }
  const orphans = db.prepare('PRAGMA foreign_key_check').all()
  if (orphans.length) {
    problems.push(`foreign_key_check: ${orphans.length} rows, e.g. ${JSON.stringify(orphans[0])}`)
  }
  for (const [table, expected] of Object.entries(snapshot.counts)) {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${quote(table)}`).get() as { n: number }
    if (row.n !== expected) problems.push(`${table}: ${row.n} rows restored, ${expected} expected`)
  }
  const applied = (
    db.prepare('SELECT name FROM d1_migrations ORDER BY id').all() as { name: string }[]
  ).map((row) => row.name)
  const unknown = applied.filter((name) => !migrations.includes(name))
  if (unknown.length) problems.push(`migrations not in this checkout: ${unknown.join(', ')}`)
  const outOfOrder = applied.some((name, i) => i > 0 && name < (applied[i - 1] ?? ''))
  if (outOfOrder) problems.push('migrations were applied out of order')
  return {
    problems,
    applied,
    behind: migrations.filter((file) => !applied.includes(file)),
    rows: snapshot.rows.length,
  }
}

export async function readSnapshot(dir: string): Promise<Snapshot> {
  const lines = (await readFile(join(dir, 'rows.jsonl'), 'utf8')).split('\n').filter(Boolean)
  return {
    schema: JSON.parse(await readFile(join(dir, 'schema.json'), 'utf8')),
    rows: lines.map((line) => JSON.parse(line)),
    counts: JSON.parse(await readFile(join(dir, 'counts.json'), 'utf8')),
  }
}

export async function checkoutMigrations() {
  const dir = new URL('../../apps/invoice/migrations/', import.meta.url)
  return (await readdir(dir)).filter((file) => file.endsWith('.sql')).sort()
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [dir, target = ':memory:'] = process.argv.slice(2)
  if (!dir) throw new Error('Usage: invoice-d1-restore-check.ts <snapshot dir> [restored.sqlite]')
  const result = restoreSnapshot(
    new DatabaseSync(target),
    await readSnapshot(dir),
    await checkoutMigrations(),
  )
  if (result.problems.length) {
    console.error(`Restore check failed:\n- ${result.problems.join('\n- ')}`)
    process.exit(1)
  }
  console.log(
    `Restored ${result.rows} rows; integrity and foreign keys ok; ${result.applied.length} migrations applied` +
      (result.behind.length ? `; newer in this checkout: ${result.behind.join(', ')}` : '') +
      '.',
  )
}

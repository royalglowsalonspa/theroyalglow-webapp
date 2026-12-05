import { readdir, readFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { checkoutMigrations, restoreSnapshot, type Snapshot } from './invoice-d1-restore-check'
import { type Query, takeSnapshot } from './invoice-d1-snapshot'

const migrationDir = new URL('../../apps/invoice/migrations/', import.meta.url)

/** An empty database migrated like production's, with Wrangler's migration history. */
async function migratedDatabase() {
  const db = new DatabaseSync(':memory:')
  const migrations = (await readdir(migrationDir)).filter((file) => file.endsWith('.sql')).sort()
  for (const file of migrations) db.exec(await readFile(new URL(file, migrationDir), 'utf8'))
  db.exec(`CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE,
    applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)`)
  const record = db.prepare('INSERT INTO d1_migrations (name) VALUES (?)')
  for (const file of migrations) record.run(file)
  return { db, migrations }
}

/** A migrated database with rows, read the way the snapshot script reads D1. */
async function sourceSnapshot(): Promise<{ snapshot: Snapshot; migrations: string[] }> {
  const { db, migrations } = await migratedDatabase()
  db.exec(`INSERT INTO issued_invoice (id, event_id, branch_id, invoice_number, issued_at,
      total_paise, snapshot_hash, snapshot_key)
    VALUES ('inv-1', 'event-1', 'b1', 'RS/2627/000001', '2026-11-25T10:00:00.000Z', 105000, 'h', 'k'),
           ('inv-2', 'event-2', 'b1', 'RS/2627/000002', '2026-11-25T11:00:00.000Z', 52500, 'h2', 'k2')`)
  db.exec(`INSERT INTO invoice_register_fact (invoice_id, received_at, issuer_name, payment_method,
      subtotal_paise, discount_paise, taxable_value_paise, cgst_paise, sgst_paise, gst_paise,
      has_split_payment)
    VALUES ('inv-2', 1, 'Royal Glow', 'cash', 52500, 0, 50000, 1250, 1250, 2500, 1)`)
  db.exec(`INSERT INTO invoice_payment_tender (invoice_id, position, method, amount_paise)
    SELECT 'inv-2', t.key, t.value ->> '$.m', t.value ->> '$.a'
    FROM json_each('[{"m":"cash","a":20000},{"m":"upi","a":32500}]') t WHERE true`)

  const schema = db
    .prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL
      AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY rowid`)
    .all() as Snapshot['schema']
  const rows: Snapshot['rows'] = []
  const counts: Record<string, number> = {}
  for (const { name } of schema.filter((entry) => entry.type === 'table')) {
    const table = db
      .prepare(`SELECT rowid AS __rowid__, * FROM "${name}" ORDER BY rowid`)
      .all() as {
      __rowid__: number
    }[]
    counts[name] = table.length
    for (const { __rowid__, ...row } of table) {
      rows.push([name, __rowid__, row as Record<string, string | number | null>])
    }
  }
  return { snapshot: { schema, rows, counts }, migrations }
}

describe('invoice D1 snapshot', () => {
  it('pages every table in rowid order and the result restores whole', async () => {
    const { db, migrations } = await migratedDatabase()
    // More rows than one page holds.
    const insert = db.prepare(`INSERT INTO issued_invoice (id, event_id, branch_id, invoice_number,
        issued_at, total_paise, snapshot_hash, snapshot_key)
      VALUES (?, ?, 'b1', ?, '2026-11-25T10:00:00.000Z', 1000, 'h', 'k')`)
    for (let i = 1; i <= 1_234; i++) {
      insert.run(`inv-${i}`, `event-${i}`, `RS/2627/${String(i).padStart(6, '0')}`)
    }
    const query: Query = async (sql, params = []) =>
      db.prepare(sql).all(...params) as Record<string, string | number | null>[]
    const { schema, lines, counts } = await takeSnapshot(query)
    expect(counts.issued_invoice).toBe(1_234)
    const rows = lines.map((line) => JSON.parse(line)) as Snapshot['rows']
    const invoiceRowids = rows
      .filter(([table]) => table === 'issued_invoice')
      .map(([, rowid]) => rowid)
    expect(invoiceRowids).toEqual([...invoiceRowids].sort((a, b) => a - b))
    const result = restoreSnapshot(
      new DatabaseSync(':memory:'),
      { schema: schema as Snapshot['schema'], rows, counts },
      migrations,
    )
    expect(result.problems).toEqual([])
  })

  it('refuses a copy that something wrote into while it ran', async () => {
    const { db } = await migratedDatabase()
    let pages = 0
    const query: Query = async (sql, params = []) => {
      if (sql.includes('WHERE rowid >') && sql.includes('"issued_invoice"') && pages++ === 0) {
        db.exec(`INSERT INTO issued_invoice (id, event_id, branch_id, invoice_number, issued_at,
            total_paise, snapshot_hash, snapshot_key)
          VALUES ('late', 'late', 'b1', 'RS/2627/999999', '2026-11-25T10:00:00.000Z', 1, 'h', 'k')`)
      }
      return db.prepare(sql).all(...params) as Record<string, string | number | null>[]
    }
    await expect(takeSnapshot(query)).rejects.toThrow(
      /Rows changed during the copy in issued_invoice/,
    )
  })

  it('refuses a database that is not the invoice portal', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE something (id TEXT)')
    const query: Query = async (sql, params = []) =>
      db.prepare(sql).all(...params) as Record<string, string | number | null>[]
    await expect(takeSnapshot(query)).rejects.toThrow(/Not the invoice portal database/)
  })
})

describe('invoice D1 restore check', () => {
  it('restores every row with its rowid, past the triggers, and finds the copy whole', async () => {
    const { snapshot, migrations } = await sourceSnapshot()
    const restored = new DatabaseSync(':memory:')
    const result = restoreSnapshot(restored, snapshot, migrations)
    expect(result.problems).toEqual([])
    expect(result.behind).toEqual([])
    expect(
      restored.prepare('SELECT rowid, invoice_number FROM issued_invoice ORDER BY rowid').all(),
    ).toEqual(
      snapshot.rows
        .filter(([table]) => table === 'issued_invoice')
        .map(([, rowid, row]) => ({ rowid, invoice_number: row.invoice_number })),
    )
    // The triggers came back after the rows: a restored record still can't change.
    expect(() => restored.prepare('UPDATE issued_invoice SET total_paise = 1').run()).toThrow()
    expect(await checkoutMigrations()).toEqual(migrations)
  })

  it('fails a copy that lost rows, an orphaned row, or a migration this checkout lacks', async () => {
    const { snapshot, migrations } = await sourceSnapshot()
    const lost = { ...snapshot, rows: snapshot.rows.filter(([, , row]) => row.id !== 'inv-1') }
    expect(restoreSnapshot(new DatabaseSync(':memory:'), lost, migrations).problems).toEqual([
      'issued_invoice: 1 rows restored, 2 expected',
    ])
    const orphan = {
      ...snapshot,
      rows: snapshot.rows.filter(
        ([table, , row]) => table !== 'issued_invoice' || row.id !== 'inv-2',
      ),
      counts: { ...snapshot.counts, issued_invoice: 1 },
    }
    expect(restoreSnapshot(new DatabaseSync(':memory:'), orphan, migrations).problems).toEqual(
      expect.arrayContaining([expect.stringMatching(/^foreign_key_check: /)]),
    )
    expect(
      restoreSnapshot(new DatabaseSync(':memory:'), snapshot, migrations.slice(0, -1)).problems,
    ).toEqual([`migrations not in this checkout: ${migrations.at(-1)}`])
  })
})

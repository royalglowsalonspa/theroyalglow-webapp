// Checks the D1 triggers of migration 0032 against the machines in
// src/state-machines.ts: every listed transition is accepted, every other one
// refused. Runs every D1 migration in an in-memory SQLite (node:sqlite), with
// foreign keys on as in D1.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { LEDGER_ACCOUNTS } from '../src/books-ledger.ts'
import {
  canTransition,
  cashDayMachine,
  creditNoteCommandMachine,
  creditNoteCommandStates,
  deliveryMachine,
  deliveryStates,
  discussionEntryAllowed,
  discussionEntryKinds,
  discussionMachine,
  discussionStates,
  immutableTables,
  journalEntryMachine,
  monthCloseMachine,
  providerOutcomeMayReplace,
  providerStatuses,
  refundMachine,
  refundStates,
  snapshotTables,
  statementLineMachine,
  supplierBillMachine,
} from '../src/state-machines.ts'

const migrations = new URL('../migrations/', import.meta.url)

async function freshDatabase() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON')
  const files = (await readdir(migrations)).filter((file) => file.endsWith('.sql')).sort()
  for (const file of files) db.exec(await readFile(new URL(file, migrations), 'utf8'))
  db.prepare(
    "INSERT INTO invoice_access_branch (branch_id, name) VALUES ('b1', 'Branch one')",
  ).run()
  return db
}

const refused = (fn, pattern = /state_machine/) => assert.throws(fn, pattern)

let sequence = 0
function issueInvoice(db, totalPaise = 100_000) {
  sequence += 1
  const id = `inv-${sequence}`
  db.prepare(`INSERT INTO issued_invoice (id, event_id, branch_id, invoice_number, issued_at,
      total_paise, snapshot_hash, snapshot_key)
    VALUES (?, ?, 'b1', ?, '2026-11-25T10:00:00.000Z', ?, 'hash', ?)`).run(
    id,
    `event-${sequence}`,
    `B1/2627/${String(sequence).padStart(6, '0')}`,
    totalPaise,
    `records/${id}.json`,
  )
  return id
}

/** The automatic email (`initial:<invoice>`), or a resend someone asked for. */
function queueEmail(db, invoiceId, operationId = `initial:${invoiceId}`) {
  const manual = !operationId.startsWith('initial:')
  db.prepare(`INSERT INTO invoice_delivery (operation_id, invoice_id, requested_by, requested_at, due_at)
    VALUES (?, ?, ?, ?, 0)`).run(
    operationId,
    invoiceId,
    manual ? 'manager@example.com' : null,
    manual ? 1 : null,
  )
  return operationId
}

const update = (db, operation, set, ...values) =>
  db.prepare(`UPDATE invoice_delivery SET ${set} WHERE operation_id = ?`).run(...values, operation)

/** Facts each target state needs, so only the transition rule decides. */
const targetFacts = {
  queued: '',
  sending: '',
  retry: ", failure = 'provider_unavailable'",
  accepted: ", provider_id = COALESCE(provider_id, 'provider-id')",
  failed: ", failure = 'provider_rejected'",
  uncertain: ", failure = 'provider_response_missing'",
}
const pinned =
  "attempts = MAX(attempts, 1), first_attempt_at = COALESCE(first_attempt_at, 1), request_hash = COALESCE(request_hash, 'request'), callback_tag = COALESCE(callback_tag, 'tag:' || operation_id)"

/** Reach `state` through listed transitions only. */
function emailIn(db, state) {
  const operation = queueEmail(db, issueInvoice(db))
  if (state === 'queued') return operation
  update(db, operation, `state = 'sending', ${pinned}`)
  if (state !== 'sending') update(db, operation, `state = ?${targetFacts[state]}`, state)
  return operation
}

test('every invoice email transition is accepted only when the machine lists it', async () => {
  const db = await freshDatabase()
  for (const from of deliveryStates) {
    for (const to of deliveryStates) {
      if (from === to) continue
      const operation = emailIn(db, from)
      const attempt = () => update(db, operation, `state = ?, ${pinned}${targetFacts[to]}`, to)
      if (canTransition(deliveryMachine, from, to)) attempt()
      else refused(attempt, /transition not allowed/)
    }
  }
})

test('an invoice email keeps its pinned request and the facts of its state', async () => {
  const db = await freshDatabase()
  const invoice = issueInvoice(db)
  refused(() =>
    db
      .prepare(
        "INSERT INTO invoice_delivery (operation_id, invoice_id, state, due_at) VALUES ('x', ?, 'sending', 0)",
      )
      .run(invoice),
  )
  refused(() =>
    db
      .prepare(
        "INSERT INTO invoice_delivery (operation_id, invoice_id, due_at, attempts) VALUES ('x', ?, 0, 1)",
      )
      .run(invoice),
  )
  const operation = queueEmail(db, invoice)
  // A replayed queue write stays idempotent while the operation is open.
  db.prepare(
    'INSERT INTO invoice_delivery (operation_id, invoice_id, due_at) VALUES (?, ?, 0) ON CONFLICT DO NOTHING',
  ).run(operation, invoice)
  refused(() => queueEmail(db, invoice, 'manual-1'), /open or blocked/)
  update(db, operation, 'due_at = 5')
  update(db, operation, `state = 'sending', ${pinned}`)
  update(db, operation, 'attempts = attempts + 1, due_at = 9')
  for (const change of [
    "request_hash = 'other'",
    "callback_tag = 'other'",
    'first_attempt_at = 2',
    'attempts = 1',
    "invoice_id = 'inv-other'",
    "requested_by = 'someone@example.com'",
  ]) {
    refused(() => update(db, operation, change))
  }
  refused(() => update(db, operation, "state = 'accepted'"), /missing its facts/)
  refused(() => update(db, operation, "state = 'failed', failure = NULL"), /missing its facts/)
  refused(
    () => update(db, operation, "provider_status = 'sent', provider_event_at = 1"),
    /missing its facts/,
  )
  update(db, operation, "state = 'accepted', provider_id = 'p-1'")
  refused(() => update(db, operation, "provider_id = 'p-2'"))
  refused(() => update(db, operation, "provider_status = 'sent'"), /missing its facts/)
  update(db, operation, "provider_status = 'sent', provider_event_at = 10")
  refused(() => update(db, operation, 'provider_status = NULL, provider_event_at = NULL'))
  // An accepted email no longer blocks a resend; a delayed one does.
  queueEmail(db, invoice, 'manual-after-sent')
  const second = issueInvoice(db)
  const accepted = queueEmail(db, second)
  update(db, accepted, `state = 'sending', ${pinned}`)
  update(db, accepted, "state = 'accepted', provider_id = 'p-3'")
  queueEmail(db, second, 'manual-2')
  const third = issueInvoice(db)
  const delayed = queueEmail(db, third)
  update(db, delayed, `state = 'sending', ${pinned}`)
  update(
    db,
    delayed,
    "state = 'accepted', provider_id = 'p-4', provider_status = 'delayed', provider_event_at = 1",
  )
  refused(() => queueEmail(db, third, 'manual-3'), /open or blocked/)
  // An uncertain email needs its pinned request.
  const unpinned = queueEmail(db, issueInvoice(db))
  update(db, unpinned, "state = 'sending', attempts = 1, first_attempt_at = 1")
  refused(
    () => update(db, unpinned, "state = 'uncertain', failure = 'request_changed'"),
    /missing its facts/,
  )
})

test('a provider outcome never moves back', async () => {
  const db = await freshDatabase()
  for (const from of providerStatuses) {
    for (const to of providerStatuses) {
      for (const at of [50, 100, 150]) {
        const operation = emailIn(db, 'accepted')
        update(db, operation, 'provider_status = ?, provider_event_at = 100', from)
        const attempt = () =>
          update(db, operation, 'provider_status = ?, provider_event_at = ?', to, at)
        if (providerOutcomeMayReplace({ status: from, at: 100 }, { status: to, at })) attempt()
        else refused(attempt, /never moves back/)
      }
    }
  }
})

function requestRefund(db, invoiceId, id, amountPaise) {
  db.prepare(`INSERT INTO invoice_refund_request (id, invoice_id, snapshot_hash, method, amount_paise,
      lines, reason, requested_by, requested_at)
    VALUES (?, ?, 'hash', 'upi', ?, '[1]', 'Service fell short', 'manager@example.com', '2026-11-26')`).run(
    id,
    invoiceId,
    amountPaise,
  )
}

/** Run `fn` with the 0032 fixture escape, in one transaction. */
function asFixture(db, fn) {
  db.exec('BEGIN')
  db.prepare("INSERT INTO invoice_state_fixture (reason) VALUES ('state machine test')").run()
  try {
    fn()
  } finally {
    db.prepare('DELETE FROM invoice_state_fixture').run()
    db.exec('COMMIT')
  }
}

const setRefund = (db, id, state, facts = '', ...values) =>
  db
    .prepare(`UPDATE invoice_refund_request SET state = ?${facts ? `, ${facts}` : ''} WHERE id = ?`)
    .run(state, ...values, id)

const refundFacts = {
  requested: '',
  approved:
    "decision = 'approved', decision_note = 'Checked', decided_by = 'owner@example.com', decided_at = '2026-11-27', credit_reason = 'deficient_service'",
  rejected:
    "decision = 'rejected', decision_note = 'Not due', decided_by = 'owner@example.com', decided_at = '2026-11-27'",
  withdrawn: "withdrawn_by = 'manager@example.com', withdrawn_at = '2026-11-27'",
  credit_note_pending: '',
  credit_note_issued: 'credit_note_id = ?',
  credit_note_refused: "refused_code = 'exceeds_remaining', refused_message = 'Too much'",
  paid_out:
    "paid_out_method = 'upi', paid_out_reference = 'UPI123456', paid_out_on = '2026-12-02', paid_out_by = 'manager@example.com', paid_out_at = '2026-12-02T10:00:00Z'",
}

const queueCommand = (db, id) =>
  db
    .prepare(
      "INSERT INTO invoice_credit_note_command (request_id, body, created_at, due_at) VALUES (?, '{}', 1, 1)",
    )
    .run(id)

function creditNoteFor(db, id, invoiceId) {
  const note = `cn-${id}`
  db.prepare(`INSERT INTO issued_credit_note (id, credit_note_number, branch_id, invoice_id,
      refund_request_id, issued_at, financial_year, reason, tax_review_status, amount_paise,
      taxable_value_paise, cgst_paise, sgst_paise, gst_paise, snapshot_key, snapshot_hash, received_at)
    VALUES (?, ?, 'b1', ?, ?, '2026-12-01T06:00:00.000Z', '2627', 'deficient_service', 'reviewed',
      1000, 952, 24, 24, 48, ?, ?, 1)`).run(
    note,
    `B1/CN2627/${String(sequence).padStart(4, '0')}`,
    invoiceId,
    id,
    `credit-notes/${note}.json`,
    'f'.repeat(64),
  )
  return note
}

/** A refund request of ₹10 brought to `state` through listed transitions only. */
function refundIn(db, state) {
  const invoiceId = issueInvoice(db)
  const id = `refund-${sequence}`
  requestRefund(db, invoiceId, id, 1_000)
  const path = {
    requested: [],
    approved: ['approved'],
    rejected: ['rejected'],
    withdrawn: ['withdrawn'],
    credit_note_pending: ['approved', 'credit_note_pending'],
    credit_note_issued: ['approved', 'credit_note_pending', 'credit_note_issued'],
    credit_note_refused: ['approved', 'credit_note_pending', 'credit_note_refused'],
    paid_out: ['approved', 'credit_note_pending', 'credit_note_issued', 'paid_out'],
  }[state]
  let note = null
  for (const step of path) {
    if (step === 'credit_note_pending') queueCommand(db, id)
    if (step === 'credit_note_issued') note = creditNoteFor(db, id, invoiceId)
    setRefund(db, id, step, refundFacts[step], ...(step === 'credit_note_issued' ? [note] : []))
  }
  return { id, invoiceId, note }
}

test('a refund request moves only through its machine', async () => {
  const db = await freshDatabase()
  for (const from of refundStates) {
    for (const to of refundStates) {
      if (from === to) continue
      const { id, invoiceId, note } = refundIn(db, from)
      let target = note
      // Side records a target needs, so only the machine decides.
      asFixture(db, () => {
        const hasCommand = [
          'credit_note_pending',
          'credit_note_issued',
          'credit_note_refused',
          'paid_out',
        ]
        if (to === 'credit_note_pending' && !hasCommand.includes(from)) queueCommand(db, id)
        if (to === 'credit_note_issued' && !note) target = creditNoteFor(db, id, invoiceId)
      })
      const attempt = () =>
        setRefund(db, id, to, refundFacts[to], ...(to === 'credit_note_issued' ? [target] : []))
      if (canTransition(refundMachine, from, to)) attempt()
      else refused(attempt)
    }
  }
})

test('a refund request keeps its facts and the refundable total', async () => {
  const db = await freshDatabase()
  const invoice = issueInvoice(db, 50_000)
  refused(() =>
    db
      .prepare(`INSERT INTO invoice_refund_request (id, invoice_id, snapshot_hash, method, amount_paise,
          lines, reason, requested_by, requested_at, decision, decision_note, decided_by, decided_at)
        VALUES ('r0', ?, 'hash', 'upi', 100, '[1]', 'x', 'm@example.com', 'now', 'approved', 'n', 'o', 'now')`)
      .run(invoice),
  )
  requestRefund(db, invoice, 'r1', 30_000)
  refused(() => requestRefund(db, invoice, 'r2', 30_000), /within the invoice total/)
  refused(() =>
    db.prepare("UPDATE invoice_refund_request SET amount_paise = 10 WHERE id = 'r1'").run(),
  )
  refused(() => db.prepare("DELETE FROM invoice_refund_request WHERE id = 'r1'").run())
  // A withdrawn request releases its amount.
  setRefund(db, 'r1', 'withdrawn', refundFacts.withdrawn)
  requestRefund(db, invoice, 'r3', 50_000)
  // A credit note must be what its pending request asked for.
  const { id, invoiceId } = refundIn(db, 'credit_note_pending')
  refused(
    () =>
      db
        .prepare(`INSERT INTO issued_credit_note (id, credit_note_number, branch_id, invoice_id,
          refund_request_id, issued_at, financial_year, reason, tax_review_status, amount_paise,
          taxable_value_paise, cgst_paise, sgst_paise, gst_paise, snapshot_key, snapshot_hash, received_at)
        VALUES ('cn-wrong', 'B1/CN2627/9999', 'b1', ?, ?, '2026-12-01', '2627', 'deficient_service',
          'reviewed', 999, 951, 24, 24, 48, 'k-wrong', ?, 1)`)
        .run(invoiceId, id, 'e'.repeat(64)),
    /matches its pending refund request/,
  )
  // Paid out after the credit note, with a reference unless in cash.
  const issued = refundIn(db, 'credit_note_issued')
  refused(
    () =>
      setRefund(
        db,
        issued.id,
        'paid_out',
        "paid_out_method = 'upi', paid_out_on = '2026-12-02', paid_out_by = 'm@example.com', paid_out_at = 'now'",
      ),
    /missing its facts/,
  )
  refused(
    () =>
      setRefund(
        db,
        issued.id,
        'paid_out',
        "paid_out_method = 'cash', paid_out_on = '2026-11-30', paid_out_by = 'm@example.com', paid_out_at = 'now'",
      ),
    /missing its facts/,
  )
  setRefund(
    db,
    issued.id,
    'paid_out',
    "paid_out_method = 'cash', paid_out_on = '2026-12-01', paid_out_by = 'm@example.com', paid_out_at = 'now'",
  )
})

const setCommand = (db, id, state, facts) =>
  db
    .prepare(`UPDATE invoice_credit_note_command SET state = ?, ${facts} WHERE request_id = ?`)
    .run(state, id)

const commandFacts = {
  queued: 'finished_at = NULL',
  sending:
    'attempts = attempts + 1, first_attempt_at = COALESCE(first_attempt_at, 1), finished_at = NULL',
  retry:
    "attempts = MAX(attempts, 1), first_attempt_at = COALESCE(first_attempt_at, 1), failure = 'admin_unreachable', finished_at = NULL",
  issued:
    'attempts = MAX(attempts, 1), first_attempt_at = COALESCE(first_attempt_at, 1), finished_at = 9',
  refused:
    'attempts = MAX(attempts, 1), first_attempt_at = COALESCE(first_attempt_at, 1), finished_at = 9',
  failed:
    "attempts = MAX(attempts, 1), first_attempt_at = COALESCE(first_attempt_at, 1), failure = 'admin_rejected_401', finished_at = 9",
}

test('a credit note email is its own document, on its own invoice', async () => {
  const db = await freshDatabase()
  const { invoiceId, note } = refundIn(db, 'credit_note_issued')
  const other = refundIn(db, 'credit_note_issued')
  const emailCreditNote = (operationId, invoice, creditNote) =>
    db
      .prepare(`INSERT INTO invoice_delivery (operation_id, invoice_id, credit_note_id, requested_by,
        requested_at, due_at) VALUES (?, ?, ?, 'owner@example.com', 1, 0)`)
      .run(operationId, invoice, creditNote)
  // The invoice's own email is open; its credit note's email still queues.
  queueEmail(db, invoiceId)
  refused(() => emailCreditNote(`credit-note:${note}`, invoiceId, other.note), /its own operation/)
  refused(
    () => emailCreditNote(`credit-note:${other.note}`, invoiceId, other.note),
    /on its invoice/,
  )
  refused(() => emailCreditNote('credit-note:none', invoiceId, null), /its own operation/)
  refused(() => emailCreditNote('manual-cn', invoiceId, note), /its own operation/)
  emailCreditNote(`credit-note:${note}`, invoiceId, note)
  // An invoice resend still waits for the invoice's own open email.
  refused(() => queueEmail(db, invoiceId, 'manual-after-cn'), /open or blocked/)
  refused(() =>
    db
      .prepare('UPDATE invoice_delivery SET credit_note_id = NULL WHERE operation_id = ?')
      .run(`credit-note:${note}`),
  )
})

test('a credit-note request to Admin moves only through its machine', async () => {
  const db = await freshDatabase()
  for (const from of creditNoteCommandStates) {
    for (const to of creditNoteCommandStates) {
      if (from === to) continue
      const { id, invoiceId } = refundIn(db, 'credit_note_pending')
      if (from !== 'queued') setCommand(db, id, 'sending', commandFacts.sending)
      if (from === 'issued') creditNoteFor(db, id, invoiceId)
      if (from === 'refused')
        setRefund(db, id, 'credit_note_refused', refundFacts.credit_note_refused)
      if (!['queued', 'sending'].includes(from)) setCommand(db, id, from, commandFacts[from])
      asFixture(db, () => {
        if (to === 'issued' && from !== 'issued') creditNoteFor(db, id, invoiceId)
        if (to === 'refused' && from !== 'refused') {
          setRefund(db, id, 'credit_note_refused', refundFacts.credit_note_refused)
        }
      })
      const attempt = () => setCommand(db, id, to, commandFacts[to])
      if (canTransition(creditNoteCommandMachine, from, to)) attempt()
      else refused(attempt)
    }
  }
  const { id } = refundIn(db, 'approved')
  refused(() =>
    db
      .prepare(
        "INSERT INTO invoice_credit_note_command (request_id, body, created_at, due_at, attempts) VALUES (?, '{}', 1, 1, 1)",
      )
      .run(id),
  )
  queueCommand(db, id)
  refused(() =>
    db
      .prepare(`UPDATE invoice_credit_note_command SET body = '{"a":1}' WHERE request_id = ?`)
      .run(id),
  )
  refused(() => db.prepare('DELETE FROM invoice_credit_note_command WHERE request_id = ?').run(id))
})

let draftSequence = 0
function countCash(
  db,
  day,
  revision,
  { depositsPaise = 4_000, refundsPaise = 0, countedPaise } = {},
) {
  draftSequence += 1
  const id = `draft-${draftSequence}`
  const expected = 10_000 - depositsPaise - refundsPaise
  const counted = countedPaise ?? expected
  db.prepare(`INSERT INTO invoice_cash_close_draft (id, source, branch_id, day, revision, observed_at,
      service_cash_paise, opening_paise, other_receipts_paise, refunds_paise, payouts_paise,
      deposits_paise, counted_paise, expected_paise, variance_paise, note, recorded_by, created_at)
    VALUES (?, 'test', 'b1', ?, ?, 1, 10000, 0, 0, ?, 0, ?, ?, ?, ?, ?, 'manager@example.com', 2)`).run(
    id,
    day,
    revision,
    refundsPaise,
    depositsPaise,
    counted,
    expected,
    counted - expected,
    revision === 1 && counted === expected ? '' : 'Recounted',
  )
  return id
}

const approveCash = (db, draftId, note = '') =>
  db
    .prepare(
      "INSERT INTO invoice_cash_close_approval (draft_id, approved_by, approved_at, note) VALUES (?, 'owner@example.com', 3, ?)",
    )
    .run(draftId, note)

let depositSequence = 0
function depositCash(db, day, draftId, amountPaise = 4_000) {
  depositSequence += 1
  db.prepare(`INSERT INTO invoice_cash_deposit_evidence (request_id, source, branch_id, day, draft_id,
      credited_on, reference, amount_paise, recorded_by, recorded_at)
    VALUES (?, 'test', 'b1', ?, ?, ?, ?, ?, 'manager@example.com', 4)`).run(
    `request-${depositSequence}`,
    day,
    draftId,
    day,
    `UTR${String(depositSequence).padStart(6, '0')}`,
    amountPaise,
  )
}

const voidDeposit = (db, day) =>
  db
    .prepare(`UPDATE invoice_cash_deposit_evidence SET voided_at = 5, voided_by = 'owner@example.com',
      void_reason = 'Wrong slip' WHERE day = ? AND voided_at IS NULL`)
    .run(day)

const cashDay = (db, day) =>
  db.prepare("SELECT state FROM invoice_cash_day_state WHERE branch_id = 'b1' AND day = ?").get(day)
    ?.state ?? 'open'

test('a cash day moves only through its machine', async () => {
  const db = await freshDatabase()
  const day = '2026-11-20'
  const walk = []
  const step = (action) => {
    const from = cashDay(db, day)
    action()
    walk.push([from, cashDay(db, day)])
  }
  refused(() => countCash(db, day, 2), /consecutive/)
  let first
  step(() => {
    first = countCash(db, day, 1)
  })
  refused(() => depositCash(db, day, first), /FOREIGN KEY|state_machine/)
  step(() => approveCash(db, first))
  refused(() => approveCash(db, first), /UNIQUE/)
  refused(() => depositCash(db, day, first, 3_999), /latest approved count/)
  step(() => depositCash(db, day, first))
  // One active deposit per day.
  refused(() => depositCash(db, day, first), /UNIQUE/)
  let second
  step(() => {
    second = countCash(db, day, 2)
  })
  refused(() => approveCash(db, first, 'late'), /UNIQUE/)
  step(() => voidDeposit(db, day))
  refused(() =>
    db
      .prepare(
        'UPDATE invoice_cash_deposit_evidence SET voided_at = NULL, voided_by = NULL, void_reason = NULL WHERE day = ?',
      )
      .run(day),
  )
  // Revision 3 carries a variance, so its approval needs a note; revision 2 is superseded.
  const third = countCash(db, day, 3, { countedPaise: 5_000 })
  refused(() => approveCash(db, second), /latest cash count/)
  refused(() => approveCash(db, third), /note for a variance/)
  step(() => approveCash(db, third, 'Short by ₹10, counted twice'))
  refused(() => depositCash(db, day, second), /FOREIGN KEY|state_machine/)
  step(() => depositCash(db, day, third))
  step(() => voidDeposit(db, day))
  refused(() =>
    db.prepare(`UPDATE invoice_cash_close_draft SET note = 'edited' WHERE id = ?`).run(third),
  )
  refused(() => db.prepare('DELETE FROM invoice_cash_close_approval WHERE draft_id = ?').run(third))
  refused(() => db.prepare('DELETE FROM invoice_cash_deposit_evidence').run())
  for (const [from, to] of walk) {
    assert.ok(
      from === to || canTransition(cashDayMachine, from, to),
      `cash day moved ${from} → ${to}`,
    )
  }
  assert.deepEqual(walk.at(-1), ['deposited', 'approved'])
})

function billSupplier(db, id, totalPaise = 10_000, billedOn = '2026-11-10') {
  db.prepare(`INSERT INTO invoice_supplier_bill (id, source, branch_id, supplier, bill_number, billed_on,
      category, total_paise, gst_paise, recorded_by, recorded_at)
    VALUES (?, 'test', 'b1', 'Supplier', ?, ?, 'consumables', ?, NULL, 'owner@example.com', 1)`).run(
    id,
    `BILL-${id}`,
    billedOn,
    totalPaise,
  )
}

const paySupplier = (db, id, billId, amountPaise, paidOn = '2026-11-12') =>
  db
    .prepare(`INSERT INTO invoice_supplier_payment (id, bill_id, paid_on, method, reference, amount_paise,
      recorded_by, recorded_at) VALUES (?, ?, ?, 'upi', ?, ?, 'owner@example.com', 2)`)
    .run(id, billId, paidOn, `UPI-${id}`, amountPaise)

const voidSupplier = (db, table, id) =>
  db
    .prepare(`UPDATE ${table} SET voided_at = 9, voided_by = 'owner@example.com',
      void_reason = 'Entered twice' WHERE id = ?`)
    .run(id)

const billState = (db, id) =>
  db.prepare('SELECT state FROM invoice_supplier_bill_state WHERE bill_id = ?').get(id).state

test('a supplier bill is paid within its balance and voided only when unpaid', async () => {
  const db = await freshDatabase()
  billSupplier(db, 'bill-1')
  const walk = []
  const step = (action) => {
    const from = billState(db, 'bill-1')
    action()
    walk.push([from, billState(db, 'bill-1')])
  }
  refused(() => paySupplier(db, 'p0', 'bill-1', 100, '2026-11-09'), /fits its balance/)
  refused(() => paySupplier(db, 'p0', 'bill-1', 10_001), /fits its balance/)
  step(() => paySupplier(db, 'p1', 'bill-1', 6_000))
  // A replay of the same payment stays a no-op.
  db.prepare(`INSERT INTO invoice_supplier_payment (id, bill_id, paid_on, method, reference, amount_paise,
      recorded_by, recorded_at) VALUES ('p1', 'bill-1', '2026-11-12', 'upi', 'UPI-p1', 6000,
      'owner@example.com', 2) ON CONFLICT DO NOTHING`).run()
  refused(() => paySupplier(db, 'p2', 'bill-1', 4_001), /fits its balance/)
  step(() => paySupplier(db, 'p2', 'bill-1', 4_000))
  refused(() => voidSupplier(db, 'invoice_supplier_bill', 'bill-1'), /no active payment/)
  step(() => voidSupplier(db, 'invoice_supplier_payment', 'p2'))
  step(() => voidSupplier(db, 'invoice_supplier_payment', 'p1'))
  refused(() => voidSupplier(db, 'invoice_supplier_payment', 'p1'), /voided, once/)
  step(() => voidSupplier(db, 'invoice_supplier_bill', 'bill-1'))
  refused(() => paySupplier(db, 'p3', 'bill-1', 100), /open bill/)
  refused(() =>
    db.prepare("UPDATE invoice_supplier_bill SET total_paise = 1 WHERE id = 'bill-1'").run(),
  )
  refused(() => db.prepare("DELETE FROM invoice_supplier_payment WHERE id = 'p1'").run())
  refused(() => db.prepare("DELETE FROM invoice_supplier_bill WHERE id = 'bill-1'").run())
  for (const [from, to] of walk) {
    assert.ok(canTransition(supplierBillMachine, from, to), `bill moved ${from} → ${to}`)
  }
  assert.deepEqual(
    walk.map(([, to]) => to),
    ['partly_paid', 'paid', 'partly_paid', 'unpaid', 'voided'],
  )
})

test('recorded finance facts never change and are never deleted', async () => {
  const db = await freshDatabase()
  const names = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
      .all()
      .map(({ name }) => name),
  )
  for (const table of immutableTables) {
    assert.ok(names.has(`${table}_fixed`), `${table} has no update guard`)
    assert.ok(names.has(`${table}_kept`), `${table} has no delete guard`)
  }
  const invoice = issueInvoice(db)
  refused(() => db.prepare('UPDATE issued_invoice SET total_paise = 1 WHERE id = ?').run(invoice))
  refused(() => db.prepare('DELETE FROM issued_invoice WHERE id = ?').run(invoice))
  db.prepare(`INSERT INTO invoice_register_fact (invoice_id, received_at, issuer_name, payment_method,
      subtotal_paise, discount_paise, taxable_value_paise, cgst_paise, sgst_paise, gst_paise)
    VALUES (?, 1, 'Royal Glow', 'upi', 100000, 0, 95238, 2381, 2381, 4762)`).run(invoice)
  db.prepare('UPDATE invoice_register_fact SET has_split_payment = 1 WHERE invoice_id = ?').run(
    invoice,
  )
  refused(() =>
    db
      .prepare('UPDATE invoice_register_fact SET has_split_payment = 0 WHERE invoice_id = ?')
      .run(invoice),
  )
  refused(() =>
    db.prepare('UPDATE invoice_register_fact SET gst_paise = 0 WHERE invoice_id = ?').run(invoice),
  )
  refused(() => db.prepare('DELETE FROM invoice_register_fact WHERE invoice_id = ?').run(invoice))
})

test('snapshots and the access roster only move forward', async () => {
  const db = await freshDatabase()
  for (const table of snapshotTables) {
    db.prepare(
      `INSERT INTO ${table} (source, branch_id, month, observed_at, body) VALUES ('test', 'b1', '2026-11', 100, '{}')`,
    ).run()
    db.prepare(`UPDATE ${table} SET observed_at = 200, body = '{"a":1}'`).run()
    refused(() => db.prepare(`UPDATE ${table} SET observed_at = 150, body = '{}'`).run())
    refused(() => db.prepare(`UPDATE ${table} SET body = '{"a":2}'`).run())
  }
  db.prepare("UPDATE invoice_roster_state SET revision = 5, body_hash = 'five' WHERE id = 1").run()
  refused(() =>
    db.prepare("UPDATE invoice_roster_state SET revision = 4, body_hash = 'four'").run(),
  )
  refused(() => db.prepare("UPDATE invoice_roster_state SET body_hash = 'other'").run())
  refused(() => db.prepare("UPDATE invoice_access_sync SET status = 'confirmed'").run())
  db.prepare("UPDATE invoice_access_sync SET status = 'confirmed', checked_at = 'now'").run()
  db.prepare("UPDATE invoice_access_sync SET status = 'failed'").run()
  refused(() => db.prepare("UPDATE invoice_access_sync SET status = 'pending'").run())
})

/** Owner, Manager and CA at b1, a Manager at b2, and the roster's Developer. */
function seedPeople(db) {
  db.prepare(
    "INSERT INTO invoice_access_branch (branch_id, name) VALUES ('b2', 'Branch two')",
  ).run()
  for (const [email, branch, role] of [
    ['owner@example.com', 'b1', 'owner'],
    ['manager@example.com', 'b1', 'manager'],
    ['ca@example.com', 'b1', 'accountant'],
    ['other@example.com', 'b2', 'manager'],
  ]) {
    db.prepare('INSERT INTO invoice_grant (email, branch_id, role) VALUES (?, ?, ?)').run(
      email,
      branch,
      role,
    )
    if (role !== 'accountant') {
      db.prepare(
        'INSERT INTO invoice_staff_assignment (email, branch_id, role) VALUES (?, ?, ?)',
      ).run(email, branch, role)
    }
  }
  db.prepare(
    "UPDATE invoice_roster_state SET revision = 1, body_hash = 'one', developer_email = 'dev@example.com' WHERE id = 1",
  ).run()
}

let threadSequence = 0
const uuid = (prefix, n) => `${prefix}${String(n).padStart(36 - prefix.length, '0')}`

function startThread(
  db,
  { kind = 'invoice', subject, by = 'ca@example.com', role = 'accountant', branch = 'b1' },
) {
  threadSequence += 1
  const id = uuid('t', threadSequence)
  db.prepare(`INSERT INTO invoice_discussion_thread (id, branch_id, subject_kind, subject_id, title,
      created_by, created_at) VALUES (?, ?, ?, ?, 'Why is GST 5% here?', ?, 1)`).run(
    id,
    branch,
    kind,
    kind === 'general' ? id : subject,
    by,
  )
  addEntry(db, id, 1, 'comment', by, role)
  return id
}

let entrySequence = 0
function addEntry(
  db,
  threadId,
  seq,
  kind,
  by,
  role,
  body = kind === 'comment' ? 'A question' : null,
) {
  entrySequence += 1
  db.prepare(`INSERT INTO invoice_discussion_entry (id, thread_id, seq, kind, author_email,
      author_role, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    uuid('e', entrySequence),
    threadId,
    seq,
    kind,
    by,
    role,
    body,
    seq,
  )
}

const discussionState = (db, threadId) =>
  db.prepare('SELECT state FROM invoice_discussion_state WHERE thread_id = ?').get(threadId).state

test('a discussion moves only through its machine, and keeps every entry', async () => {
  const db = await freshDatabase()
  seedPeople(db)
  const invoice = issueInvoice(db)
  for (const state of discussionStates) {
    for (const kind of discussionEntryKinds) {
      // A thread in `state`, through listed entries only.
      const thread = startThread(db, { kind: 'general' })
      if (state === 'resolved')
        addEntry(db, thread, 2, 'resolved', 'manager@example.com', 'manager')
      assert.equal(discussionState(db, thread), state)
      const next = state === 'resolved' ? 3 : 2
      const attempt = () => addEntry(db, thread, next, kind, 'owner@example.com', 'owner')
      if (discussionEntryAllowed[state].includes(kind)) {
        attempt()
        const after = kind === 'resolved' ? 'resolved' : kind === 'reopened' ? 'open' : state
        assert.equal(discussionState(db, thread), after)
        if (after !== state) assert.ok(canTransition(discussionMachine, state, after))
      } else refused(attempt, /entry not allowed/)
    }
  }
  // Entries come in order, from people at the branch, in their own role.
  const thread = startThread(db, { subject: invoice })
  refused(
    () => addEntry(db, thread, 3, 'comment', 'owner@example.com', 'owner'),
    /entry not allowed/,
  )
  refused(
    () => addEntry(db, thread, 2, 'comment', 'other@example.com', 'manager'),
    /entry not allowed/,
  )
  refused(() => addEntry(db, thread, 2, 'comment', 'ca@example.com', 'owner'), /entry not allowed/)
  refused(
    () => addEntry(db, thread, 2, 'comment', 'owner@example.com', 'developer'),
    /entry not allowed/,
  )
  refused(() => addEntry(db, thread, 2, 'comment', 'dev@example.com', 'owner'), /entry not allowed/)
  addEntry(db, thread, 2, 'comment', 'dev@example.com', 'developer')
  addEntry(db, thread, 3, 'resolved', 'ca@example.com', 'accountant')
  addEntry(db, thread, 4, 'reopened', 'ca@example.com', 'accountant', 'One more thing')
  refused(() =>
    db
      .prepare("UPDATE invoice_discussion_entry SET body = 'edited' WHERE thread_id = ?")
      .run(thread),
  )
  refused(() => db.prepare('DELETE FROM invoice_discussion_entry WHERE thread_id = ?').run(thread))
  refused(() =>
    db.prepare("UPDATE invoice_discussion_thread SET title = 'Edited' WHERE id = ?").run(thread),
  )
  refused(() => db.prepare('DELETE FROM invoice_discussion_thread WHERE id = ?').run(thread))
  const { comment_count: comments } = db
    .prepare('SELECT comment_count FROM invoice_discussion_state WHERE thread_id = ?')
    .get(thread)
  assert.equal(comments, 2)
})

test('a discussion names a record of its branch, started by someone there', async () => {
  const db = await freshDatabase()
  seedPeople(db)
  const invoice = issueInvoice(db)
  startThread(db, { subject: invoice })
  // One thread per record.
  refused(
    () => startThread(db, { subject: invoice, by: 'owner@example.com', role: 'owner' }),
    /UNIQUE/,
  )
  refused(() => startThread(db, { subject: 'inv-none' }), /names a record/)
  refused(
    () => startThread(db, { subject: invoice, by: 'other@example.com', role: 'manager' }),
    /names a record/,
  )
  refused(
    () =>
      startThread(db, { subject: invoice, branch: 'b2', by: 'other@example.com', role: 'manager' }),
    /names a record/,
  )
  refused(() => startThread(db, { kind: 'cash_day', subject: '2026-02-30' }), /CHECK/)
  refused(() => startThread(db, { kind: 'month', subject: '2026-13' }), /CHECK/)
  startThread(db, { kind: 'cash_day', subject: '2026-11-20' })
  startThread(db, { kind: 'month', subject: '2026-11' })
  startThread(db, { kind: 'general', by: 'dev@example.com', role: 'developer' })
  // The first entry is the starter's own comment.
  threadSequence += 1
  const id = uuid('t', threadSequence)
  db.prepare(`INSERT INTO invoice_discussion_thread (id, branch_id, subject_kind, subject_id, title,
      created_by, created_at) VALUES (?, 'b1', 'general', ?, 'Topic', 'ca@example.com', 1)`).run(
    id,
    id,
  )
  refused(() => addEntry(db, id, 1, 'comment', 'owner@example.com', 'owner'), /entry not allowed/)
  refused(
    () => addEntry(db, id, 1, 'resolved', 'ca@example.com', 'accountant'),
    /entry not allowed/,
  )
})

/** The branch month's issued invoices and credit notes, counted as a close counts them. */
const monthCounts = (db, month, branch = 'b1') =>
  db
    .prepare(`SELECT
      (SELECT COUNT(*) FROM issued_invoice WHERE branch_id = ?1
        AND strftime('%Y-%m', issued_at, '+330 minutes') = ?2) AS invoices,
      (SELECT COUNT(*) FROM issued_credit_note WHERE branch_id = ?1
        AND strftime('%Y-%m', issued_at, '+330 minutes') = ?2) AS creditNotes`)
    .get(branch, month)

let draftVersion = 0
/** A draft holding the month's documents as they are now, unless `counts` says otherwise (null: an older draft). */
function saveCloseDraft(db, month, branch = 'b1', counts = monthCounts(db, month, branch)) {
  draftVersion += 1
  const id = randomUUID()
  const version = db
    .prepare(
      'SELECT COALESCE(MAX(version), 0) + 1 AS v FROM invoice_monthly_close_draft WHERE branch_id = ? AND month = ?',
    )
    .get(branch, month).v
  db.prepare(`INSERT INTO invoice_monthly_close_draft (id, branch_id, month, version, captured_at,
      created_at, created_by, object_key, sha256, bytes, invoice_count, credit_note_count)
    VALUES (?, ?, ?, ?, 1, 2, 'owner@example.com', ?, ?, 100, ?, ?)`).run(
    id,
    branch,
    month,
    version,
    `monthly-close/${id}.json`,
    String(draftVersion).padStart(64, 'a'),
    counts?.invoices ?? null,
    counts?.creditNotes ?? null,
  )
  return id
}

/** The portal's latest invoice and credit note (rowids), as a close records them. */
const latestDocuments = (db) =>
  db
    .prepare(`SELECT (SELECT COALESCE(MAX(rowid), 0) FROM issued_invoice) AS invoice,
      (SELECT COALESCE(MAX(rowid), 0) FROM issued_credit_note) AS creditNote`)
    .get()

const reviewDraft = (db, draftId, outcome, at = 10) =>
  db
    .prepare(`INSERT INTO invoice_monthly_close_review (id, draft_id, sha256, actor_email, outcome,
      note, recorded_at)
    SELECT ?, id, sha256, 'owner@example.com', ?, 'CA feedback', ? FROM invoice_monthly_close_draft
    WHERE id = ?`)
    .run(randomUUID(), outcome, at, draftId)

/** Milliseconds at 00:00 IST on the first of the month after `month`. */
const afterMonth = (month) => {
  const [year, m] = month.split('-').map(Number)
  return Date.UTC(year, m, 1) - 330 * 60_000
}

function closeEvent(
  db,
  month,
  kind,
  {
    by = 'owner@example.com',
    draftId = null,
    reason = null,
    at,
    watermarks = kind === 'closed' ? latestDocuments(db) : null,
  } = {},
) {
  const seq = db
    .prepare(
      "SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM invoice_month_close_event WHERE branch_id = 'b1' AND month = ?",
    )
    .get(month).s
  db.prepare(`INSERT INTO invoice_month_close_event (id, branch_id, month, seq, kind, draft_id,
      reason, actor_email, recorded_at, invoice_watermark, credit_note_watermark)
    VALUES (?, 'b1', ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    randomUUID(),
    month,
    seq,
    kind,
    draftId,
    reason,
    by,
    at ?? afterMonth(month),
    watermarks?.invoice ?? null,
    watermarks?.creditNote ?? null,
  )
}

const monthState = (db, month) =>
  db
    .prepare("SELECT state FROM invoice_month_close_state WHERE branch_id = 'b1' AND month = ?")
    .get(month)?.state ?? 'open'

test('a month closes only on the CA sign-off of its latest draft, and reopens with a reason', async () => {
  const db = await freshDatabase()
  seedPeople(db)
  const month = '2026-10'
  const first = saveCloseDraft(db, month)
  const close = (options) => () => closeEvent(db, month, 'closed', { draftId: first, ...options })
  // No CA sign-off yet, or the latest feedback asks for changes.
  refused(close(), /CA sign-off/)
  reviewDraft(db, first, 'reviewed', 10)
  reviewDraft(db, first, 'changes_requested', 11)
  refused(close(), /CA sign-off/)
  reviewDraft(db, first, 'reviewed', 12)
  // Not before the month has ended in IST, not by a Manager or the CA, not a
  // reopening of an open month, and not on an older draft.
  refused(close({ at: afterMonth(month) - 1 }), /CA sign-off/)
  refused(close({ by: 'manager@example.com' }), /CA sign-off/)
  refused(close({ by: 'ca@example.com' }), /CA sign-off/)
  refused(() => closeEvent(db, month, 'reopened', { reason: 'Too early' }), /CA sign-off/)
  const second = saveCloseDraft(db, month)
  reviewDraft(db, second, 'reviewed')
  refused(close(), /CA sign-off/)
  close({ draftId: second })()
  assert.equal(monthState(db, month), 'closed')
  assert.ok(canTransition(monthCloseMachine, 'open', 'closed'))
  refused(close({ draftId: second }), /CA sign-off/)
  refused(
    () => closeEvent(db, month, 'reopened', { by: 'manager@example.com', reason: 'x' }),
    /CA sign-off/,
  )
  refused(() => closeEvent(db, month, 'reopened'), /CHECK/)
  closeEvent(db, month, 'reopened', { by: 'dev@example.com', reason: 'A late invoice arrived' })
  assert.equal(monthState(db, month), 'open')
  assert.ok(canTransition(monthCloseMachine, 'closed', 'open'))
  refused(() => db.prepare("UPDATE invoice_month_close_event SET reason = 'edited'").run())
  refused(() => db.prepare('DELETE FROM invoice_month_close_event').run())
})

test('a closed month refuses every record dated inside it until it is reopened', async () => {
  const db = await freshDatabase()
  seedPeople(db)
  const month = '2026-10'
  // Records made while the month was open.
  const counted = countCash(db, '2026-10-14', 1)
  approveCash(db, counted)
  depositCash(db, '2026-10-14', counted)
  const unapproved = countCash(db, '2026-10-15', 1)
  billSupplier(db, 'oct-bill', 10_000, '2026-10-10')
  billSupplier(db, 'oct-unpaid', 5_000, '2026-10-11')
  paySupplier(db, 'oct-pay', 'oct-bill', 1_000, '2026-10-12')
  const draft = saveCloseDraft(db, month)
  reviewDraft(db, draft, 'reviewed')
  closeEvent(db, month, 'closed', { draftId: draft })

  const locked = /month is closed/
  refused(() => countCash(db, '2026-10-20', 1), locked)
  refused(() => approveCash(db, unapproved), locked)
  refused(() => voidDeposit(db, '2026-10-14'), locked)
  refused(() => billSupplier(db, 'oct-bill-2', 10_000, '2026-10-25'), locked)
  refused(() => voidSupplier(db, 'invoice_supplier_bill', 'oct-unpaid'), locked)
  refused(() => paySupplier(db, 'oct-pay-2', 'oct-bill', 1_000, '2026-10-20'), locked)
  refused(() => voidSupplier(db, 'invoice_supplier_payment', 'oct-pay'), locked)
  refused(() => saveCloseDraft(db, month), locked)
  refused(() => reviewDraft(db, draft, 'changes_requested', 20), locked)
  // Records dated in an open month are untouched, even on an October bill.
  countCash(db, '2026-11-02', 1)
  paySupplier(db, 'nov-pay', 'oct-bill', 1_000, '2026-11-03')
  // A refund paid out in a closed month waits too.
  const issued = refundIn(db, 'credit_note_issued')
  const december = saveCloseDraft(db, '2026-12')
  reviewDraft(db, december, 'reviewed')
  closeEvent(db, '2026-12', 'closed', { draftId: december })
  const payout = (on) => () =>
    setRefund(
      db,
      issued.id,
      'paid_out',
      `paid_out_method = 'cash', paid_out_on = '${on}', paid_out_by = 'm@example.com', paid_out_at = 'now'`,
    )
  refused(payout('2026-12-02'), locked)
  payout('2027-01-02')()
  // Reopened, the month takes changes again.
  closeEvent(db, month, 'reopened', { reason: 'Recount on the 20th' })
  countCash(db, '2026-10-20', 1)
  voidSupplier(db, 'invoice_supplier_payment', 'oct-pay')
})

test('a month closes only on a draft holding every invoice and credit note of the month', async () => {
  const db = await freshDatabase()
  seedPeople(db)
  const month = '2026-11' // issueInvoice dates invoices 25/11/2026
  issueInvoice(db)
  const first = saveCloseDraft(db, month)
  reviewDraft(db, first, 'reviewed')
  // An invoice arrives after the draft was saved: the draft no longer holds the month.
  issueInvoice(db)
  refused(() => closeEvent(db, month, 'closed', { draftId: first }), /every document/)
  // A draft saved before drafts counted their documents can't close a month.
  const older = saveCloseDraft(db, month, 'b1', null)
  reviewDraft(db, older, 'reviewed')
  refused(() => closeEvent(db, month, 'closed', { draftId: older }), /every document/)
  // A draft holding fewer documents than the month has is refused however it is written.
  const short = saveCloseDraft(db, month, 'b1', { invoices: 1, creditNotes: 0 })
  reviewDraft(db, short, 'reviewed')
  refused(() => closeEvent(db, month, 'closed', { draftId: short }), /every document/)
  const current = saveCloseDraft(db, month)
  reviewDraft(db, current, 'reviewed')
  // The close must record the portal's latest documents as they are.
  refused(
    () =>
      closeEvent(db, month, 'closed', {
        draftId: current,
        watermarks: { invoice: 0, creditNote: 0 },
      }),
    /every document/,
  )
  closeEvent(db, month, 'closed', { draftId: current })
  assert.equal(monthState(db, month), 'closed')
})

test('documents that reach a closed month after its close are listed for review', async () => {
  const db = await freshDatabase()
  seedPeople(db)
  const month = '2026-11'
  const factFor = (id, receivedAt) =>
    db
      .prepare(`INSERT INTO invoice_register_fact (invoice_id, received_at, issuer_name, payment_method,
        subtotal_paise, discount_paise, taxable_value_paise, cgst_paise, sgst_paise, gst_paise)
      VALUES (?, ?, 'Royal Glow', 'upi', 100000, 0, 95238, 2381, 2381, 4762)`)
      .run(id, receivedAt)
  const closedAt = afterMonth(month) + 1_000
  factFor(issueInvoice(db), closedAt - 5_000)
  const draft = saveCloseDraft(db, month)
  reviewDraft(db, draft, 'reviewed')
  closeEvent(db, month, 'closed', { draftId: draft, at: closedAt })
  // Two invoices arrive after the close; one's clock reads before it. Both are
  // late: the close recorded the documents it held, not a time.
  const skewed = issueInvoice(db)
  factFor(skewed, closedAt - 1)
  const later = issueInvoice(db)
  factFor(later, closedAt + 1)
  const late = db
    .prepare(
      "SELECT kind, document_id, received_at FROM invoice_month_close_late_document WHERE branch_id = 'b1' ORDER BY document_id",
    )
    .all()
  assert.deepEqual(
    late.map(({ kind, document_id, received_at }) => [kind, document_id, received_at]),
    [
      ['invoice', skewed, closedAt - 1],
      ['invoice', later, closedAt + 1],
    ].sort((a, b) => a[1].localeCompare(b[1])),
  )
  // Reopened, nothing is late; closing again needs a draft holding all three.
  closeEvent(db, month, 'reopened', { reason: 'Two invoices arrived' })
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM invoice_month_close_late_document').get().n, 0)
  refused(() => closeEvent(db, month, 'closed', { draftId: draft }), /every document/)
})

test('a test fixture can build historic rows only inside one transaction', async () => {
  const db = await freshDatabase()
  const operation = queueEmail(db, issueInvoice(db))
  db.exec('BEGIN')
  db.prepare("INSERT INTO invoice_state_fixture (reason) VALUES ('historic delivery')").run()
  update(db, operation, "state = 'accepted'")
  db.prepare('DELETE FROM invoice_state_fixture').run()
  db.exec('COMMIT')
  refused(() => update(db, operation, "state = 'queued'"), /transition not allowed/)
})

let payoutSequence = 0
/** Record a refund (₹10, credit note of 01/12/2026) paid back on `on`, by `method`. */
function payRefund(db, id, method = 'cash', on = '2026-12-02') {
  payoutSequence += 1
  setRefund(
    db,
    id,
    'paid_out',
    "paid_out_method = ?, paid_out_reference = ?, paid_out_on = ?, paid_out_by = 'manager@example.com', paid_out_at = '2026-12-02T10:00:00Z'",
    method,
    method === 'cash' ? null : `UTR-OUT-${payoutSequence}`,
    on,
  )
}

test('a cash count names the refunds paid out in cash that day, and so does its approval', async () => {
  const db = await freshDatabase()
  const day = '2026-12-02'
  const refund = () => refundIn(db, 'credit_note_issued').id
  // Paid back in cash before anyone counted the day.
  payRefund(db, refund())
  refused(() => countCash(db, day, 1), /less than the refunds/)
  const first = countCash(db, day, 1, { refundsPaise: 1_000 })
  // Another cash refund before the approval: the count no longer covers the day.
  payRefund(db, refund())
  refused(() => approveCash(db, first), /count the day again/)
  // A replayed save of the earlier count stays a no-op.
  db.prepare(
    'INSERT INTO invoice_cash_close_draft SELECT * FROM invoice_cash_close_draft WHERE id = ? ON CONFLICT DO NOTHING',
  ).run(first)
  approveCash(db, countCash(db, day, 2, { refundsPaise: 2_000 }))
  assert.equal(cashDay(db, day), 'approved')
  // On an approved day a cash refund must already be counted; one paid by bank needn't be.
  const uncounted = refund()
  refused(() => payRefund(db, uncounted), /doesn't include this refund/)
  payRefund(db, refund(), 'upi')
  // A count may name more than the portal recorded (refunds paid before it had them).
  approveCash(db, countCash(db, day, 3, { refundsPaise: 4_000 }))
  payRefund(db, uncounted)
  payRefund(db, refund())
  refused(() => payRefund(db, refund()), /doesn't include this refund/)
  // Each day counts its own refunds.
  payRefund(db, refund(), 'cash', '2026-12-03')
  refused(() => countCash(db, '2026-12-03', 1), /less than the refunds/)
  countCash(db, '2026-12-03', 1, { refundsPaise: 1_000 })
})

let importSequence = 0
/** A statement import of `lines` ([reference, postedOn, direction, amountPaise]). */
function importStatement(db, lines, branch = 'b1', account = 'HDFC') {
  importSequence += 1
  const id = randomUUID()
  db.prepare(`INSERT INTO invoice_statement_import (id, branch_id, account, digest, row_count,
      imported_by, imported_at) VALUES (?, ?, ?, ?, ?, 'manager@example.com', 1)`).run(
    id,
    branch,
    account,
    String(importSequence).padStart(64, 'c'),
    lines.length,
  )
  for (const [reference, postedOn, direction, amountPaise] of lines) {
    db.prepare(`INSERT INTO invoice_statement_entry (import_id, branch_id, account, reference,
        posted_on, direction, amount_paise) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      id,
      branch,
      account,
      reference,
      postedOn,
      direction,
      amountPaise,
    )
  }
  return id
}

let matchSequence = 0
function matchLine(
  db,
  reference,
  kind,
  targetId,
  { by = 'manager@example.com', branch = 'b1' } = {},
) {
  matchSequence += 1
  const id = uuid('m', matchSequence)
  db.prepare(`INSERT INTO invoice_statement_match (id, branch_id, account, reference, target_kind,
      target_id, matched_by, matched_at) VALUES (?, ?, 'HDFC', ?, ?, ?, ?, 10)`).run(
    id,
    branch,
    reference,
    kind,
    String(targetId),
    by,
  )
  return id
}

const unmatch = (db, matchId, { by = 'manager@example.com', reason = 'Wrong record' } = {}) =>
  db
    .prepare(`UPDATE invoice_statement_match SET unmatched_by = ?, unmatched_at = 20,
      unmatch_reason = ? WHERE id = ?`)
    .run(by, reason, matchId)

const lineState = (db, reference) =>
  db
    .prepare(`SELECT EXISTS (SELECT 1 FROM invoice_statement_match WHERE branch_id = 'b1'
      AND account = 'HDFC' AND reference = ? AND unmatched_at IS NULL) AS matched`)
    .get(reference).matched
    ? 'matched'
    : 'unmatched'

const depositOf = (db, day) =>
  db
    .prepare('SELECT id FROM invoice_cash_deposit_evidence WHERE day = ? AND voided_at IS NULL')
    .get(day).id

test('a bank statement line is matched to one record that fits it, and unmatched once with a reason', async () => {
  const db = await freshDatabase()
  seedPeople(db)
  // A deposit of the 20th's cash, credited that day; a supplier payment by UPI
  // and one in cash on 12/11/2026; refunds paid back by UPI and in cash on 02/12/2026.
  const counted = countCash(db, '2026-11-20', 1)
  approveCash(db, counted)
  depositCash(db, '2026-11-20', counted)
  const deposit = depositOf(db, '2026-11-20')
  billSupplier(db, 'bill-m', 10_000)
  paySupplier(db, 'pay-upi', 'bill-m', 6_000)
  db.prepare(`INSERT INTO invoice_supplier_payment (id, bill_id, paid_on, method, amount_paise,
      recorded_by, recorded_at) VALUES ('pay-cash', 'bill-m', '2026-11-12', 'cash', 1000,
      'owner@example.com', 2)`).run()
  const bankRefund = refundIn(db, 'credit_note_issued').id
  payRefund(db, bankRefund, 'upi')
  const cashRefund = refundIn(db, 'credit_note_issued').id
  payRefund(db, cashRefund)
  importStatement(db, [
    ['DEPOSIT-LINE', '2026-11-21', 'credit', 4_000],
    ['EARLY-CREDIT', '2026-11-19', 'credit', 4_000],
    ['SHORT-CREDIT', '2026-11-21', 'credit', 3_999],
    ['NEFT-SUPPLIER', '2026-11-15', 'debit', 6_000],
    ['CASH-PAYMENT', '2026-11-15', 'debit', 1_000],
    ['REFUND-OUT', '2026-12-03', 'debit', 1_000],
    ['CASH-REFUND', '2026-12-03', 'debit', 1_000],
  ])
  importStatement(db, [['B2-CREDIT', '2026-11-21', 'credit', 4_000]], 'b2')

  const misfit = /matched by the branch Owner or Manager to an active record/
  // Only the branch's Owner or Manager matches; never the CA or another branch's Manager.
  refused(
    () => matchLine(db, 'DEPOSIT-LINE', 'cash_deposit', deposit, { by: 'ca@example.com' }),
    misfit,
  )
  refused(
    () => matchLine(db, 'DEPOSIT-LINE', 'cash_deposit', deposit, { by: 'other@example.com' }),
    misfit,
  )
  // The record must fit: direction, amount, dated on or before the line, the
  // line's branch, an active record of a bank movement.
  refused(() => matchLine(db, 'NEFT-SUPPLIER', 'cash_deposit', deposit), misfit)
  refused(() => matchLine(db, 'SHORT-CREDIT', 'cash_deposit', deposit), misfit)
  refused(() => matchLine(db, 'EARLY-CREDIT', 'cash_deposit', deposit), misfit)
  refused(
    () =>
      matchLine(db, 'B2-CREDIT', 'cash_deposit', deposit, {
        by: 'other@example.com',
        branch: 'b2',
      }),
    misfit,
  )
  refused(() => matchLine(db, 'CASH-PAYMENT', 'supplier_payment', 'pay-cash'), misfit)
  refused(() => matchLine(db, 'CASH-REFUND', 'refund_payout', cashRefund), misfit)
  refused(() => matchLine(db, 'DEPOSIT-LINE', 'cash_deposit', 'missing'), misfit)
  refused(() => matchLine(db, 'NOT-A-LINE', 'cash_deposit', deposit), misfit)

  const walk = []
  const step = (reference, action) => {
    const from = lineState(db, reference)
    const result = action()
    walk.push([from, lineState(db, reference)])
    return result
  }
  const depositMatch = step('DEPOSIT-LINE', () =>
    matchLine(db, 'DEPOSIT-LINE', 'cash_deposit', deposit),
  )
  const supplierMatch = step('NEFT-SUPPLIER', () =>
    matchLine(db, 'NEFT-SUPPLIER', 'supplier_payment', 'pay-upi', { by: 'owner@example.com' }),
  )
  const refundMatch = step('REFUND-OUT', () =>
    matchLine(db, 'REFUND-OUT', 'refund_payout', bankRefund, { by: 'dev@example.com' }),
  )
  // One active match per line and per record.
  const recount = countCash(db, '2026-11-21', 1)
  approveCash(db, recount)
  depositCash(db, '2026-11-21', recount)
  const second = depositOf(db, '2026-11-21')
  refused(() => matchLine(db, 'DEPOSIT-LINE', 'cash_deposit', second), /UNIQUE/)
  importStatement(db, [['LATER-CREDIT', '2026-11-22', 'credit', 4_000]])
  refused(() => matchLine(db, 'LATER-CREDIT', 'cash_deposit', deposit), /UNIQUE/)
  const laterMatch = step('LATER-CREDIT', () =>
    matchLine(db, 'LATER-CREDIT', 'cash_deposit', second),
  )
  // A matched record can't be voided.
  refused(() => voidDeposit(db, '2026-11-20'), /matched to a bank statement line/)
  refused(
    () => voidSupplier(db, 'invoice_supplier_payment', 'pay-upi'),
    /matched to a bank statement line/,
  )

  // A match ends once, with a reason, by the branch's Owner or Manager; it is never edited or deleted.
  const endsOnce = /only ends, once/
  refused(() => unmatch(db, depositMatch, { reason: null }), /CHECK/)
  refused(() => unmatch(db, depositMatch, { by: 'ca@example.com' }), endsOnce)
  refused(
    () =>
      db
        .prepare('UPDATE invoice_statement_match SET target_id = ? WHERE id = ?')
        .run(String(second), depositMatch),
    endsOnce,
  )
  refused(
    () => db.prepare('DELETE FROM invoice_statement_match WHERE id = ?').run(depositMatch),
    /kept/,
  )
  step('DEPOSIT-LINE', () => unmatch(db, depositMatch))
  refused(() => unmatch(db, depositMatch, { reason: 'Again' }), endsOnce)
  refused(
    () =>
      db
        .prepare("UPDATE invoice_statement_match SET unmatch_reason = 'Edited' WHERE id = ?")
        .run(depositMatch),
    endsOnce,
  )
  // Unmatched, the line can be matched again; both matches are kept.
  const rematch = step('DEPOSIT-LINE', () => matchLine(db, 'DEPOSIT-LINE', 'cash_deposit', deposit))
  assert.equal(
    db
      .prepare("SELECT COUNT(*) AS n FROM invoice_statement_match WHERE reference = 'DEPOSIT-LINE'")
      .get().n,
    2,
  )

  // A closed month locks its lines' matches, both ways; other months are untouched.
  step('LATER-CREDIT', () => unmatch(db, laterMatch, { by: 'owner@example.com' }))
  const draft = saveCloseDraft(db, '2026-11')
  reviewDraft(db, draft, 'reviewed')
  closeEvent(db, '2026-11', 'closed', { draftId: draft })
  refused(() => matchLine(db, 'LATER-CREDIT', 'cash_deposit', second), /month is closed/)
  refused(() => unmatch(db, rematch), /outside a closed month/)
  step('REFUND-OUT', () => unmatch(db, refundMatch))
  closeEvent(db, '2026-11', 'reopened', { reason: 'Bank matching' })
  step('LATER-CREDIT', () => matchLine(db, 'LATER-CREDIT', 'cash_deposit', second))
  // Unmatched, a record can be voided again, and a voided one no longer fits.
  step('NEFT-SUPPLIER', () => unmatch(db, supplierMatch))
  voidSupplier(db, 'invoice_supplier_payment', 'pay-upi')
  refused(() => matchLine(db, 'NEFT-SUPPLIER', 'supplier_payment', 'pay-upi'), misfit)
  step('DEPOSIT-LINE', () => unmatch(db, rematch))
  voidDeposit(db, '2026-11-20')
  refused(() => matchLine(db, 'DEPOSIT-LINE', 'cash_deposit', deposit), misfit)

  for (const [from, to] of walk) {
    assert.ok(canTransition(statementLineMachine, from, to), `line moved ${from} → ${to}`)
  }
})

/** A manual journal entry of `lines`, posted as `by` (D1 0038). */
function postEntry(
  db,
  {
    id = randomUUID(),
    branch = 'b1',
    date = '2026-11-20',
    memo = 'Salaries for November',
    lines,
    reverses = null,
    by = 'owner@example.com',
  },
) {
  db.prepare(`INSERT INTO invoice_journal_entry (id, branch_id, entry_date, memo, lines,
      reverses_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1)`).run(
    id,
    branch,
    date,
    memo,
    JSON.stringify(lines),
    reverses,
    by,
  )
  return id
}
const salaries = [
  { account: '5300', debit: 50_000, credit: 0 },
  { account: '1010', debit: 0, credit: 50_000 },
]
const mirror = (lines) =>
  lines.map(({ account, debit, credit }) => ({ account, debit: credit, credit: debit }))

test('the chart of accounts is the one the books derive to, and changes only by migration', async () => {
  const db = await freshDatabase()
  assert.deepEqual(
    db
      .prepare(
        'SELECT code, name, kind, manual, manual_debit FROM invoice_ledger_account ORDER BY code',
      )
      .all()
      .map(({ manual_debit, ...row }) => ({
        ...row,
        manual: row.manual === 1,
        manualDebit: manual_debit === 1,
      })),
    LEDGER_ACCOUNTS.map((account) => ({
      code: account.code,
      name: account.name,
      kind: account.kind,
      manual: account.manual,
      manualDebit: 'manualDebit' in account && account.manualDebit === true,
    })),
  )
  refused(
    () => db.prepare("UPDATE invoice_ledger_account SET name = 'Till' WHERE code = '1000'").run(),
    /only by migration/,
  )
  refused(() => db.prepare("DELETE FROM invoice_ledger_account WHERE code = '1000'").run())
})

test('a journal entry is posted balanced by the branch Owner, and corrected only by its reversal', async () => {
  const db = await freshDatabase()
  seedPeople(db)
  const invalid = /posted by the branch Owner/
  // Only the branch Owner (the Developer included) posts.
  for (const by of ['manager@example.com', 'ca@example.com', 'other@example.com']) {
    refused(() => postEntry(db, { lines: salaries, by }), invalid)
  }
  // Balanced, each line one side in whole paise, on accounts open to manual entries.
  for (const lines of [
    [salaries[0], { account: '1010', debit: 0, credit: 49_999 }],
    [salaries[0], { account: '4000', debit: 0, credit: 50_000 }],
    [salaries[0], { account: '2100', debit: 0, credit: 50_000 }],
    [salaries[0], { account: '9999', debit: 0, credit: 50_000 }],
    [
      { account: '5300', debit: 100, credit: 100 },
      { account: '1010', debit: 0, credit: 0 },
    ],
    [
      { account: '5300', debit: 1.5, credit: 0 },
      { account: '1010', debit: 0, credit: 1.5 },
    ],
    [
      { account: '5300', debit: '100', credit: 0 },
      { account: '1010', debit: 0, credit: '100' },
    ],
    [salaries[0], { account: '1010', debit: 0, credit: -50_000 }],
  ]) {
    refused(() => postEntry(db, { lines }), invalid)
  }
  refused(() => postEntry(db, { lines: [salaries[0]] }), invalid)
  const posted = postEntry(db, { lines: salaries })
  const elsewhere = postEntry(db, { lines: salaries, branch: 'b2', by: 'dev@example.com' })
  // A replayed post stays a no-op.
  db.prepare(`INSERT INTO invoice_journal_entry SELECT * FROM invoice_journal_entry WHERE id = ?
    ON CONFLICT DO NOTHING`).run(posted)
  refused(
    () => db.prepare("UPDATE invoice_journal_entry SET memo = 'Edited' WHERE id = ?").run(posted),
    /never changes/,
  )
  refused(() => db.prepare('DELETE FROM invoice_journal_entry WHERE id = ?').run(posted), /kept/)

  const reversal = /mirrors the entry it reverses/
  refused(() => postEntry(db, { lines: salaries, reverses: posted, date: '2026-11-21' }), reversal)
  refused(
    () => postEntry(db, { lines: mirror(salaries), reverses: posted, date: '2026-11-19' }),
    reversal,
  )
  refused(() => postEntry(db, { lines: mirror(salaries), reverses: elsewhere }), reversal)
  refused(() => postEntry(db, { lines: mirror(salaries), reverses: randomUUID() }), reversal)
  refused(
    () =>
      postEntry(db, {
        lines: [...mirror(salaries), { account: '1000', debit: 0, credit: 0 }],
        reverses: posted,
      }),
    /state_machine/,
  )
  const state = (id) =>
    db.prepare('SELECT COUNT(*) AS n FROM invoice_journal_entry WHERE reverses_id = ?').get(id).n
      ? 'reversed'
      : 'posted'
  const before = state(posted)
  const reversed = postEntry(db, { lines: mirror(salaries), reverses: posted, date: '2026-11-21' })
  assert.ok(canTransition(journalEntryMachine, before, state(posted)))
  assert.equal(state(posted), 'reversed')
  // Reversed once; a reversal is not reversed.
  refused(
    () => postEntry(db, { lines: mirror(salaries), reverses: posted, date: '2026-11-22' }),
    /UNIQUE/,
  )
  refused(
    () => postEntry(db, { lines: salaries, reverses: reversed, date: '2026-11-22' }),
    reversal,
  )

  // A closed month takes no entry dated in it; an entry of it is reversed in an open month.
  const october = postEntry(db, { lines: salaries, date: '2026-10-31' })
  const draft = saveCloseDraft(db, '2026-10')
  reviewDraft(db, draft, 'reviewed')
  closeEvent(db, '2026-10', 'closed', { draftId: draft })
  refused(() => postEntry(db, { lines: salaries, date: '2026-10-15' }), /month is closed/)
  refused(
    () => postEntry(db, { lines: mirror(salaries), reverses: october, date: '2026-10-31' }),
    /month is closed/,
  )
  postEntry(db, { lines: mirror(salaries), reverses: october, date: '2026-11-02' })
})

test('a manual entry records GST paid as a debit to output GST, and only its reversal credits it', async () => {
  const db = await freshDatabase()
  seedPeople(db)
  const gstPaid = [
    { account: '2100', debit: 2_500, credit: 0 },
    { account: '2110', debit: 2_500, credit: 0 },
    { account: '1010', debit: 0, credit: 5_000 },
  ]
  const paid = postEntry(db, { lines: gstPaid, memo: 'GST paid for October' })
  // Crediting output GST outside a reversal would create tax without a document.
  refused(
    () =>
      postEntry(db, {
        lines: [
          { account: '1010', debit: 2_500, credit: 0 },
          { account: '2100', debit: 0, credit: 2_500 },
        ],
      }),
    /posted by the branch Owner/,
  )
  postEntry(db, { lines: mirror(gstPaid), reverses: paid, date: '2026-11-21' })
})

test('a split payment is saved as its two tenders, once, adding up to the invoice', async () => {
  const db = await freshDatabase()
  const fact = (invoice, split, method = 'cash') =>
    db
      .prepare(`INSERT INTO invoice_register_fact (invoice_id, received_at, issuer_name,
        payment_method, subtotal_paise, discount_paise, taxable_value_paise, cgst_paise,
        sgst_paise, gst_paise, has_split_payment)
      VALUES (?, 1, 'Royal Glow', ?, 100000, 0, 95238, 2381, 2381, 4762, ?)`)
      .run(invoice, method, split)
  const tender = (invoice, position, method, amount) =>
    db
      .prepare(`INSERT INTO invoice_payment_tender (invoice_id, position, method, amount_paise)
      VALUES (?, ?, ?, ?) ON CONFLICT (invoice_id, position) DO NOTHING`)
      .run(invoice, position, method, amount)
  const single = issueInvoice(db)
  fact(single, 0)
  refused(() => tender(single, 0, 'cash', 100_000), /two tenders/)

  const split = issueInvoice(db)
  fact(split, 1)
  refused(() => tender(split, 1, 'upi', 40_000), /two tenders/)
  refused(() => tender(split, 0, 'upi', 60_000), /two tenders/)
  tender(split, 0, 'cash', 60_000)
  refused(() => tender(split, 1, 'cash', 40_000), /two tenders/)
  refused(() => tender(split, 1, 'upi', 39_999), /two tenders/)
  tender(split, 1, 'upi', 40_000)
  // A replayed ingest is a no-op; the saved pair never changes.
  tender(split, 0, 'cash', 60_000)
  tender(split, 1, 'upi', 40_000)
  refused(() =>
    db
      .prepare('UPDATE invoice_payment_tender SET amount_paise = 1 WHERE invoice_id = ?')
      .run(split),
  )
  refused(() => db.prepare('DELETE FROM invoice_payment_tender WHERE invoice_id = ?').run(split))
})

test('a journal download is a branch record; a GSTR-3B download names its GSTIN', async () => {
  const db = await freshDatabase()
  const record = (kind, branch, gstin) =>
    db
      .prepare(`INSERT INTO invoice_report_export (id, actor_email, source, report_kind, month,
        branch_id, gstin, generated_at, document_count, row_count, total_paise, content_sha256,
        schema_version)
      VALUES (?, 'ca@example.com', 'test', ?, '2026-10', ?, ?, 1, 2, 4, 100, ?, 1)`)
      .run(randomUUID(), kind, branch, gstin, 'a'.repeat(64))
  const gstin = '29CHCPR8550F1ZZ'
  record('journal_csv', 'b1', null)
  refused(() => record('journal_csv', null, null), /CHECK/)
  refused(() => record('journal_csv', 'b1', gstin), /CHECK/)
  record('gstr3b_csv', null, gstin)
  refused(() => record('gstr3b_csv', 'b1', gstin), /CHECK/)
  refused(() => record('balance_sheet', 'b1', null), /CHECK/)
  refused(
    () => db.prepare("UPDATE invoice_report_export SET month = '2026-11'").run(),
    /never change/,
  )
})

/**
 * The explicit state machines of the portal's D1 records (finance-platform
 * design §5). D1 migration 0032 enforces each one with triggers, and
 * `test/state-machines.test.mjs` checks every listed transition is accepted
 * and every other one refused. Change a machine here, in the migration and in
 * the design together.
 */

export interface Transition<State extends string> {
  readonly event: string
  readonly from: readonly State[]
  readonly to: State
}

export interface Machine<State extends string> {
  readonly states: readonly State[]
  /** States a record may be created in. */
  readonly initial: readonly State[]
  readonly transitions: readonly Transition<State>[]
  /** States with no transition out, apart from the listed ones. */
  readonly terminal: readonly State[]
}

/**
 * The reason a state-machine trigger gave for refusing a write, as a sentence,
 * or null when the error is something else. D1 reports it as
 * "D1_ERROR: state_machine: <reason>: SQLITE_CONSTRAINT …".
 */
export function machineRefusal(error: unknown): string | null {
  const match = /state_machine: ([^:]+)/.exec(
    String(error instanceof Error ? error.message : error),
  )
  const reason = match?.[1]?.trim()
  return reason ? `${reason.charAt(0).toUpperCase()}${reason.slice(1)}.` : null
}

/** Whether `from → to` is a listed transition (staying in a state is not a transition). */
export function canTransition<State extends string>(
  machine: Machine<State>,
  from: State,
  to: State,
): boolean {
  return machine.transitions.some(
    (transition) => transition.to === to && transition.from.includes(from),
  )
}

// SM-1: one email (or resend) of an invoice. `sending → sending` is the
// re-claim of an expired three-minute lease, which only adds an attempt.
export const deliveryStates = [
  'queued',
  'sending',
  'retry',
  'accepted',
  'failed',
  'uncertain',
] as const
export type DeliveryState = (typeof deliveryStates)[number]

export const deliveryMachine = {
  states: deliveryStates,
  initial: ['queued'],
  transitions: [
    { event: 'claim', from: ['queued', 'retry'], to: 'sending' },
    { event: 'provider accepted the request', from: ['sending'], to: 'accepted' },
    { event: 'temporary failure', from: ['sending'], to: 'retry' },
    { event: 'refused before any request was pinned', from: ['sending'], to: 'failed' },
    { event: 'outcome unknown after a pinned request', from: ['sending'], to: 'uncertain' },
    {
      event: 'signed provider callback for the pinned request',
      from: ['retry', 'uncertain', 'failed'],
      to: 'accepted',
    },
    { event: 'recipient blocked by the provider', from: ['queued', 'retry'], to: 'failed' },
  ],
  terminal: ['accepted', 'failed', 'uncertain'],
} as const satisfies Machine<DeliveryState>

/** A new operation waits while another operation of the same invoice is open or blocked. */
export const deliveryOpenStates = [
  'queued',
  'retry',
  'sending',
  'uncertain',
] as const satisfies readonly DeliveryState[]
export const deliveryBlockingProviderStatuses = ['delayed', 'suppressed', 'complained'] as const

// SM-2: the provider's outcome of an accepted email. A callback never lowers the
// phase. Within a phase only a newer event wins; at the same instant a failure
// beats a delivery and a bounce beats a failure.
export const providerStatuses = [
  'sent',
  'delayed',
  'delivered',
  'bounced',
  'failed',
  'suppressed',
  'complained',
] as const
export type ProviderStatus = (typeof providerStatuses)[number]

export const providerPhase = {
  sent: 1,
  delayed: 2,
  delivered: 3,
  bounced: 3,
  failed: 3,
  suppressed: 4,
  complained: 5,
} as const satisfies Record<ProviderStatus, number>

/** Same-instant replacements inside phase 3. */
export const providerSameInstantWins = [
  ['delivered', 'failed'],
  ['delivered', 'bounced'],
  ['failed', 'bounced'],
] as const satisfies readonly (readonly [ProviderStatus, ProviderStatus])[]

export function providerOutcomeMayReplace(
  current: { status: ProviderStatus; at: number },
  next: { status: ProviderStatus; at: number },
): boolean {
  const from = providerPhase[current.status]
  const to = providerPhase[next.status]
  if (to !== from) return to > from
  if (next.at !== current.at) return next.at > current.at
  return (
    next.status === current.status ||
    providerSameInstantWins.some(([a, b]) => a === current.status && b === next.status)
  )
}

// SM-3: a refund request, from the Manager's or Owner's request to the money
// going back (D1 migrations 0032 and 0033).
export const refundStates = [
  'requested',
  'approved',
  'rejected',
  'withdrawn',
  'credit_note_pending',
  'credit_note_issued',
  'credit_note_refused',
  'paid_out',
] as const
export type RefundState = (typeof refundStates)[number]

export const refundMachine = {
  states: refundStates,
  initial: ['requested'],
  transitions: [
    {
      event: 'owner approves, choosing the credit-note reason',
      from: ['requested'],
      to: 'approved',
    },
    { event: 'owner rejects', from: ['requested'], to: 'rejected' },
    { event: 'requester or owner withdraws', from: ['requested'], to: 'withdrawn' },
    { event: 'credit note asked of Admin', from: ['approved'], to: 'credit_note_pending' },
    {
      event: 'Admin issued the credit note',
      from: ['credit_note_pending'],
      to: 'credit_note_issued',
    },
    {
      event: 'Admin refused the credit note',
      from: ['credit_note_pending'],
      to: 'credit_note_refused',
    },
    { event: 'money returned to the customer', from: ['credit_note_issued'], to: 'paid_out' },
  ],
  terminal: ['rejected', 'withdrawn', 'credit_note_refused', 'paid_out'],
} as const satisfies Machine<RefundState>

/** Requests that no longer hold part of the invoice's refundable amount. */
export const refundReleasedStates = [
  'rejected',
  'withdrawn',
  'credit_note_refused',
] as const satisfies readonly RefundState[]

// SM-5: the portal's request to Admin for a credit note. Admin answers the same
// credit note to a retry, so a lost answer is simply asked again.
export const creditNoteCommandStates = [
  'queued',
  'sending',
  'retry',
  'issued',
  'refused',
  'failed',
] as const
export type CreditNoteCommandState = (typeof creditNoteCommandStates)[number]

export const creditNoteCommandMachine = {
  states: creditNoteCommandStates,
  initial: ['queued'],
  transitions: [
    { event: 'claim', from: ['queued', 'retry'], to: 'sending' },
    { event: 'Admin issued it', from: ['sending'], to: 'issued' },
    { event: 'Admin refused it', from: ['sending'], to: 'refused' },
    { event: 'Admin unreachable or busy', from: ['sending'], to: 'retry' },
    { event: 'Admin rejected the request, or retries ran out', from: ['sending'], to: 'failed' },
    { event: 'owner asks again', from: ['failed'], to: 'queued' },
  ],
  terminal: ['issued', 'refused'],
} as const satisfies Machine<CreditNoteCommandState>

// SM-6: a branch's cash day, derived by the view `invoice_cash_day_state` (a day
// without a count has no row: `open`). A new revision reopens the count.
export const cashDayStates = [
  'open',
  'counted',
  'approved',
  'deposited',
  'deposit_superseded',
] as const
export type CashDayState = (typeof cashDayStates)[number]

export const cashDayMachine = {
  states: cashDayStates,
  initial: ['open'],
  transitions: [
    { event: 'count saved (revision 1)', from: ['open'], to: 'counted' },
    { event: 'count revised', from: ['counted', 'approved'], to: 'counted' },
    { event: 'count revised after its deposit', from: ['deposited'], to: 'deposit_superseded' },
    { event: 'owner approves the latest count', from: ['counted'], to: 'approved' },
    { event: 'bank deposit evidence recorded', from: ['approved'], to: 'deposited' },
    { event: 'deposit evidence voided', from: ['deposited'], to: 'approved' },
    { event: 'superseded deposit voided', from: ['deposit_superseded'], to: 'counted' },
  ],
  terminal: [],
} as const satisfies Machine<CashDayState>

// SM-7: a supplier bill. Payment status is derived from active payments.
export const supplierBillStates = ['unpaid', 'partly_paid', 'paid', 'voided'] as const
export type SupplierBillState = (typeof supplierBillStates)[number]

export const supplierBillMachine = {
  states: supplierBillStates,
  initial: ['unpaid'],
  transitions: [
    { event: 'payment below the balance', from: ['unpaid', 'partly_paid'], to: 'partly_paid' },
    { event: 'payment settling the balance', from: ['unpaid', 'partly_paid'], to: 'paid' },
    { event: 'payment voided', from: ['partly_paid', 'paid'], to: 'partly_paid' },
    { event: 'last payment voided', from: ['partly_paid', 'paid'], to: 'unpaid' },
    { event: 'bill voided', from: ['unpaid'], to: 'voided' },
  ],
  terminal: ['voided'],
} as const satisfies Machine<SupplierBillState>

// SM-13: a discussion thread (D1 0034). Its state is the latest status entry;
// comments need an open thread. Every entry is kept as written.
export const discussionStates = ['open', 'resolved'] as const
export type DiscussionState = (typeof discussionStates)[number]

export const discussionMachine = {
  states: discussionStates,
  initial: ['open'],
  transitions: [
    { event: 'resolved by anyone at the branch', from: ['open'], to: 'resolved' },
    { event: 'reopened by anyone at the branch', from: ['resolved'], to: 'open' },
  ],
  terminal: [],
} as const satisfies Machine<DiscussionState>

/** The entry each transition writes, and what a comment needs. */
export const discussionEntryKinds = ['comment', 'resolved', 'reopened'] as const
export type DiscussionEntryKind = (typeof discussionEntryKinds)[number]
export const discussionEntryAllowed: Record<DiscussionState, readonly DiscussionEntryKind[]> = {
  open: ['comment', 'resolved'],
  resolved: ['reopened'],
}

// SM-8: a branch's IST month (D1 0035). No event means open. A close needs the
// month to have ended and the CA's sign-off ("reviewed") as the latest
// feedback on the latest draft; a reopen needs a reason. While closed, nothing
// dated in the month is added or voided (`monthLockedTables`).
export const monthCloseStates = ['open', 'closed'] as const
export type MonthCloseState = (typeof monthCloseStates)[number]

export const monthCloseMachine = {
  states: monthCloseStates,
  initial: ['open'],
  transitions: [
    { event: 'owner closes on the CA sign-off of the latest draft', from: ['open'], to: 'closed' },
    { event: 'owner reopens with a reason', from: ['closed'], to: 'open' },
  ],
  terminal: [],
} as const satisfies Machine<MonthCloseState>

/** Records a closed month locks, and the date that places each in a month. */
export const monthLockedTables = {
  invoice_cash_close_draft: 'day',
  invoice_cash_close_approval: "its count's day",
  invoice_cash_deposit_evidence: 'day',
  invoice_supplier_bill: 'billed_on',
  invoice_supplier_payment: 'paid_on',
  invoice_refund_request: 'paid_out_on (the payout)',
  invoice_monthly_close_draft: 'month',
  invoice_monthly_close_review: "its draft's month",
  invoice_statement_match: "its statement line's posting date",
  invoice_journal_entry: 'entry_date',
} as const

/**
 * A manual journal entry (SM-12, D1 0038). Posted once by the branch Owner,
 * balanced, on accounts open to manual entries; never changed or deleted. A
 * correction is a reversing entry that mirrors it line for line, once; a
 * reversal is not itself reversed. The derived journal (src/books-ledger.ts)
 * has no states: it is read from the documents.
 */
export const journalEntryStates = ['posted', 'reversed'] as const
export type JournalEntryState = (typeof journalEntryStates)[number]

export const journalEntryMachine = {
  states: journalEntryStates,
  initial: ['posted'],
  transitions: [{ event: 'the Owner posts its reversing entry', from: ['posted'], to: 'reversed' }],
  terminal: ['reversed'],
} as const satisfies Machine<JournalEntryState>

/**
 * A bank statement line's match (SM-11, D1 0037): to a cash deposit (credit),
 * a supplier payment or a refund paid out by bank (debit) of its branch, with
 * the same amount and dated on or before the line. A match ends once, with a
 * reason; the line can then be matched again. One active match per line and
 * per record; a matched record can't be voided.
 */
export const statementLineStates = ['unmatched', 'matched'] as const
export type StatementLineState = (typeof statementLineStates)[number]

export const statementLineMachine = {
  states: statementLineStates,
  initial: ['unmatched'],
  transitions: [
    {
      event: 'owner or manager matches it to a fitting record',
      from: ['unmatched'],
      to: 'matched',
    },
    { event: 'owner or manager unmatches it with a reason', from: ['matched'], to: 'unmatched' },
  ],
  terminal: [],
} as const satisfies Machine<StatementLineState>

/**
 * A day's cash refunds (FD-5, D1 0037): a count names at least the refunds the
 * portal paid out in cash that day, an approval needs the same, and a cash
 * payout on a day whose latest count is approved must already be counted.
 */
export const cashRefundRules = [
  'count: refunds_paise >= cash refunds paid out that day',
  'approve: the counted refunds still cover the day',
  'pay out in cash: an approved latest count already includes it',
] as const

/** Voidable records (deposit evidence, supplier payments): voiding is one-way. */
export const voidableStates = ['active', 'voided'] as const
export type VoidableState = (typeof voidableStates)[number]

export const voidableMachine = {
  states: voidableStates,
  initial: ['active'],
  transitions: [{ event: 'void with a reason', from: ['active'], to: 'voided' }],
  terminal: ['voided'],
} as const satisfies Machine<VoidableState>

// Cloudflare Access policy sync (single row).
export const accessSyncStates = ['pending', 'confirmed', 'failed'] as const
export type AccessSyncState = (typeof accessSyncStates)[number]

export const accessSyncMachine = {
  states: accessSyncStates,
  initial: ['pending'],
  transitions: [
    { event: 'policy matches the grants', from: ['pending', 'failed'], to: 'confirmed' },
    { event: 'policy check failed', from: ['pending', 'confirmed'], to: 'failed' },
  ],
  terminal: [],
} as const satisfies Machine<AccessSyncState>

/**
 * Records that never change once written (SM-10). `invoice_register_fact` may
 * only gain `has_split_payment` (0 → 1); everything else is refused.
 */
export const immutableTables = [
  'issued_invoice',
  'invoice_register_fact',
  'invoice_line_tax_fact',
  'original_invoice_archive',
  'invoice_monthly_close_draft',
  'invoice_monthly_close_download',
  'invoice_monthly_close_review',
  'invoice_register_export',
  'invoice_report_export',
  'invoice_cash_close_month_export',
  'invoice_supplier_register_export',
  'invoice_supplier_bill_evidence',
  'invoice_email_webhook_receipt',
  'invoice_delivery_review',
  'invoice_statement_import',
  'invoice_statement_entry',
  'invoice_grant_change',
  'invoice_settlement_grant_change',
  'invoice_cash_close_draft',
  'invoice_cash_close_approval',
  'issued_credit_note',
  'credit_note_line_fact',
  'invoice_discussion_thread',
  'invoice_discussion_entry',
  'invoice_month_close_event',
  'invoice_ledger_account',
  'invoice_journal_entry',
  'invoice_payment_tender',
] as const

/** Snapshots of Neon observations only move to a newer observation. */
export const snapshotTables = [
  'invoice_checkout_collections',
  'invoice_source_coverage',
  'invoice_branch_settlement',
] as const

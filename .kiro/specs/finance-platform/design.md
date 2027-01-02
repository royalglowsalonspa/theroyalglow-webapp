# Finance platform: design

Status: in progress (started 01/12/2026). Owner of the plan: the Developer.
Progress is tracked in [tasks.md](tasks.md). Access and the checkout email
hand-off are specified in [invoice-portal-admin-control](../invoice-portal-admin-control/design.md).

## 1. Goal

Turn invoice.theroyalglow.in into the finance back office of every Royal Glow
branch: every tax document, every rupee in and out, GST returns, the month's
books, and the conversation between the Owner, the Manager, the Developer and
the chartered accountant (CA), with nothing kept on paper or in chat.

The user's standing rule applies to everything here: every lifecycle is an
explicit state machine, enforced by the database, and tested transition by
transition (section 5).

## 2. Reference architecture

The design copies how established systems split the work, because the same
split has already been proven at scale:

| Practice | Where it comes from | What we take |
| --- | --- | --- |
| A finalized invoice never changes; corrections are new documents that reference it | [Stripe invoice lifecycle](https://docs.stripe.com/invoicing/overview) and [credit notes](https://docs.stripe.com/invoicing/dashboard/credit-notes); CGST Act s.34 | Invoices and credit notes are immutable once issued; a refund is a credit note, never an edit |
| The point of sale issues documents; the books consume them through an idempotent integration | Shopify POS / Square feeding Xero, QuickBooks or Zoho Books | Admin (Neon) issues; the portal receives signed events and never numbers a tax document |
| Money movement is an immutable, double-entry ledger checked by invariants | [Stripe Ledger](https://stripe.com/blog/ledger-stripe-system-for-tracking-and-validating-money-movement) | Books are journal entries derived from documents; debits equal credits per entry |
| A closed period is locked; reopening is an audited act | [Zoho Books transaction locking](https://www.zoho.com/books/help/settings/transaction-locking.html), Tally's edit log | Month close is a state machine whose closed state refuses writes dated inside it |
| Maker-checker for money out | Banking dual control | Refunds: a Manager or Owner requests, the Owner (or Developer) decides |
| One cash drawer per branch per day: expected vs counted, then banked | POS cash management | Daily cash close → approval → deposit evidence → bank statement match |

Indian rules applied (confirm each with the CA before go-live; none of this is
legal advice):

- Tax invoice serial numbers are consecutive, at most 16 characters, unique per
  financial year (CGST Rules r.46). Already true for invoices (`invoice_sequence`).
- A credit note carries the supplier's details, a consecutive serial number in
  its own series, the original invoice's number and date, and the credited
  taxable value, rate and tax (CGST Rules r.53(1A)). It is declared in the
  return of the month it is issued, and no later than 30 November after the
  financial year of the supply (CGST Act s.34(2), as amended in 2022)
  ([summary](https://layers.md/in/credit-note-format-gst)).
- Beauty and spa services are supplied where they are performed (IGST Act
  s.12(4)), so every salon invoice is intra-state: CGST + SGST, never IGST.
- GSTR-1 tables used by a B2C salon: Table 7 (B2C small, by place of supply and
  rate), Table 12 (HSN/SAC summary, split B2B/B2C), Table 13 (documents issued:
  number ranges per series, cancelled count); Table 4 and 9B only once buyer
  GSTINs are captured ([GSTR-1 tables](https://eztax.in/questions/what-details-are-reported-in-gstr-1)).
  Credit notes to unregistered customers are netted into Table 7 of the month
  they are issued (common practice; CA to confirm).
- E-invoicing (IRN) is mandatory only above ₹5 crore aggregate turnover and not
  for B2C; out of scope until a branch crosses it.

## 3. Systems of record

```
Admin (Next.js) + Neon                      Invoice portal (Worker) + D1 + R2
──────────────────────────                  ─────────────────────────────────
issues invoices, credit notes  ── events ─▶ documents register, PDFs, email
numbering per branch + FY                   refund workflow, cash, bank, bills
payments at checkout, gems,   ◀─ commands ─ approved credit-note requests
memberships, settlement                     GST returns, month close, books,
access roster (Owner/Mgr/CA)  ── roster ──▶ discussions, CA read-only access
```

- **Neon is the only issuer of tax documents.** Invoices already are; credit
  notes join them (FD-1). A credit note touches the same facts as checkout
  (numbering, gems, customer lifetime value, Admin reports), so it is written
  in one Neon transaction.
- **The portal owns finance workflows and reporting.** It stores what Neon
  issued exactly as received (signed, hashed, immutable), and adds the finance
  records only it has: refund decisions, cash counts, deposits, supplier bills,
  bank lines, month close, journal, discussions.
- **Channels** (all HMAC-signed over the raw body with a timestamp, idempotent
  by a stable id, retried with backoff, each with its own explicit machine):
  - events Admin → portal: `invoice.issued` (exists), `credit_note.issued` (new);
  - roster Admin → portal (exists);
  - commands portal → Admin: `credit_note.request` (new). Admin answers with the
    issued credit note, so a retried command returns the same document.

## 4. Modules

| Module | State | Notes |
| --- | --- | --- |
| Access (Owner/Manager/CA/Developer per branch) | built | invoice-portal-admin-control |
| Invoice register, line-tax register, CSV exports | exists | Codex |
| Email delivery queue + provider callbacks | exists | machine hardened (SM-1, SM-2) |
| Refunds and credit notes | built (extends Codex's requests) | SM-3, SM-4, SM-5; gems reversal (FD-4, SM-15) and membership minutes (FD-9, SM-16) in the same Neon transaction |
| GST summary, GST review, GSTIN close, numbering review | exists | net of credit notes (portal review, close drafts, GSTIN close, Neon `monthly_gst_summary`, Admin sales reports) |
| GSTR-1 export (Tables 7, 12, 13; JSON + CSV) | built | per GSTIN per month; `buildGstr1` (business) + `gstr1-report.ts` (Worker) |
| Daily cash close, approvals, deposits | exists | machine made explicit (SM-6) |
| Bank and provider statement import | exists | matching machine new (SM-11) |
| Supplier bills and payments (+ evidence) | exists | machine hardened (SM-7) |
| Month close (drafts, CA review) | exists | becomes an explicit, locking period machine (SM-8) |
| Books: chart of accounts, journal, trial balance with balances brought forward, balance sheet, P&L, journal CSV | **new** | derived from documents (SM-12, FD-11) |
| GSTR-3B Table 3.1(a) worksheet | **new** | from the GSTR-1 figures (FD-11) |
| Nightly D1 and R2 backup outside the portal | **new** | FD-12 |
| Discussions on any record (all roles incl. CA) | **new** | SM-13 |
| Branch settlement view | exists | Neon ledger stays authoritative |

## 5. State machine catalogue

Enforcement levels: **DB** = CHECK constraints + triggers that refuse anything
not listed; **code** = guarded SQL in the route only (implicit; to be fixed).
Every machine has one transition table in code (`apps/invoice/src/state-machines.ts`
for D1 machines, `packages/business/src/finance/` for shared ones) that the
tests walk exhaustively.

### SM-1 Email delivery operation (`invoice_delivery.state`, D1) — DB (0032, 0033)

One operation emails one document: the invoice (`initial:<invoice>` or a
manual resend) or one of its credit notes (`credit-note:<credit note>`,
`credit_note_id` set). Each document has at most one open or blocked email.

States: `queued`, `sending`, `retry`, `accepted`, `failed`, `uncertain`.

| Event | From → To | Notes |
| --- | --- | --- |
| create | ∅ → queued | ingest (`initial:<invoice>`) or a manual resend; refused while another operation of the invoice blocks (`queued/sending/retry/uncertain`, or provider `delayed/suppressed/complained`) |
| claim | queued, retry → sending; sending → sending | attempts + 1; the second form re-claims an expired 3-minute lease |
| finish | sending → accepted, retry, failed, uncertain | accepted needs the provider id |
| callback | sending, retry, uncertain, accepted → accepted | a signed provider event for the pinned request |
| contact blocked | queued, retry, sending → failed | before any request was pinned |

Invariants: `queued` has no attempt, hash or provider id; every other state has
`attempts ≥ 1` and a first attempt time; `uncertain` has a pinned request;
`accepted` has a provider id; `failed` and `uncertain` say why. Once set,
`request_hash`, `callback_tag`, `provider_id` and `first_attempt_at` never
change, `attempts` never decreases, and identity columns never change.
`failed` is terminal; `accepted` only moves forward on SM-2.

### SM-2 Provider outcome (`invoice_delivery.provider_status`, D1) — was code

Phases: `sent` (1) → `delayed` (2) → `delivered | bounced | failed` (3) →
`suppressed` (4) → `complained` (5). A callback never lowers the phase; within
a phase only a newer event wins (at the same instant `failed`/`bounced` beat
`delivered`, and `bounced` beats `failed`). Set only on `accepted` operations,
with the event time.

### SM-3 Refund request (`invoice_refund_request`, D1) — was code, extended

States: `requested` → `approved` | `rejected` | `withdrawn`;
`approved` → `credit_note_pending` → `credit_note_issued` | `credit_note_refused`;
`credit_note_issued` → `paid_out`.

- `requested`: a Manager or Owner asks; the amount fits the original tender less
  every open or approved request.
- `approved` / `rejected`: the branch Owner (or the Developer) decides once,
  with a note. Decisions never change.
- `withdrawn`: the requester withdraws before a decision.
- `credit_note_pending`: the command to Admin is queued; retried until Admin
  answers. `credit_note_refused` keeps Admin's reason (e.g. the invoice was
  already fully credited) and is terminal.
- `credit_note_issued`: Admin returned the credit note; its PDF and the
  customer email follow SM-1 with the credit note as the document.
- `paid_out`: the Manager or Owner records how the money went back (method,
  reference unless cash, date ≥ the credit note date). Terminal.

Request facts (invoice, snapshot hash, tender, amount, lines, reason, requester)
never change after creation.

### SM-4 Credit note (Neon `credit_note`) — new

Issued only, immutable. Numbered `{invoice prefix}/CN{FY}/{sequence ≥ 4 digits}`
(at most 16 characters) from `credit_note_sequence` per branch and financial
year, in the same transaction as the document. Lines credit part or all of the
invoice's lines; a line's credits never exceed its amount; tax per credited line
uses the line's stored rate with the invoice rounding (taxable = round half up
of amount × 10 000 / (10 000 + rate), CGST = floor(tax / 2), SGST = rest).
Errors are corrected by a further document, never by an edit.

Neon refuses at commit a credit note whose transaction leaves its invoice's
gems batch owing a reversal (SM-15) or its membership owing minutes (SM-16):
both are written with the credit note, by `insertCreditNote`. Credit notes are
declared in the month of issue (CGST Act s.34(2)): the Neon
`monthly_gst_summary` (0050) and the Admin daily and weekly sales reports net
them in their own month, and so do the portal's GST review, close drafts, GSTIN
close and GSTR-1.

### SM-15 Gems reversal (Neon `loyalty_transaction` type `reversed`) — DB (0051, 0052)

A credit note on a service invoice lowers what the invoice earns (1 gem per
₹100 of its total net of every credit note on it, floor). The invoice's batch
keeps that; the rest of its **unspent** gems are taken back as a `reversed`
row naming the batch and the credit note, at the batch's branch. Spent gems
are never clawed back; if spent gems of the batch come back later (their free
service didn't happen), what is still owed is taken back in the same
transaction as the return (`returnGemsStatements`). `loyalty_reversal_due`
computes what is owed; the guard accepts a reversal only of exactly that
amount; reversals never change; at commit, a new credit note's batches and the
batches of any allocation given back owe nothing. A batch whose invoice has no
credit note is never touched, whatever its amount. Unspent gems are earned −
active allocations − expired − reversed, so redemption and expiry never use
reversed gems.

### SM-16 Membership refund (Neon `membership_surrender`) — DB (0051, 0053)

A credit note on a membership purchase gives back the minutes its money bought:
the credited share of the invoice, in minutes, rounded up, counted over all
its credit notes (so rounding never exceeds one minute), from the minutes
still free (`total − used − held − surrendered`). One `membership_surrender`
row per credit note, of exactly `membership_surrender_due` minutes, never
changed; `spa_membership.surrendered_minutes` follows the rows (checked at
commit); a refund whose minutes aren't free is refused (`minutes_in_use`, the
portal shows Admin's reason); a membership left with nothing (all used or
surrendered, none held) is cancelled. Price paid and minutes sold never change
(0022), so settlement keeps valuing a delivered minute at price ÷ minutes sold.

### SM-5 Credit-note command (`invoice_credit_note_command`, D1) — new

`queued` → `sending` → `issued` | `refused` | `retry` (→ `sending`); `sending`
re-claims after its lease. Same shape and invariants as SM-1 (one pinned body,
attempts only grow, terminal states final).

### SM-6 Cash day (per branch and IST day, D1) — was code

Derived state, exposed as the view `invoice_cash_day_state`:
`open` (no count) → `counted` (latest revision unapproved) → `approved` →
`deposited`; a new revision reopens to `counted`; voiding the deposit returns to
`approved`. Guards in the database:

- revisions are gap-free (1, 2, 3 …) and immutable;
- only the day's latest revision can be approved, once;
- deposit evidence needs the latest revision's approval and the same amount;
  one active deposit per day and per reference; voiding is one-way;
- a day in a closed month (SM-8) takes no revision, approval or deposit.

### SM-7 Supplier bill and payment (D1) — was code

Bill: `open` → `voided` (one-way; only with no active payment). Derived payment
status: `unpaid` → `partly_paid` → `paid` from active payments. A payment needs
an open bill, a date on or after the bill date, and never takes the active total
over the bill total. Payment: `active` → `voided` (one-way). Recorded facts never
change; bills and payments dated in a closed month are refused.

### SM-8 Month close (per branch and month, D1) — DB (0035)

`open` → `closed` (the branch Owner, once the IST month has ended, on the CA's
"reviewed" as the latest feedback on the latest draft, and only if that draft
holds every invoice and credit note of the month: the draft counts them in the
same read as its registers, and documents are only ever added, so equal counts
are the same documents) → `open` (Owner or Developer, with a reason) … The
state is the latest of an append-only event log. Drafts and CA feedback carry
the review detail (draft saved, changes requested, next draft). Documents Admin
issued keep arriving after a close (they are legal records); a close records
the portal's latest invoice and credit note (rowid watermarks), and a view
lists the month's documents above them, which is the derived "needs review".
A close draft (package v2) freezes the invoice, line-tax and credit-note
registers and the net reviewed GST. A closed month refuses every record dated inside it: cash counts,
approvals, deposits and their voids, supplier bills and payments and their
voids, refund payouts, close drafts and CA feedback.

### SM-9 Issue outbox (Neon `invoice_issue_outbox`) — DB (0049)

`pending` → `leased` → `published` | `failed` | `pending` (retry);
`leased` → `leased` (expired lease re-claimed). `published` and `failed` are
mutually exclusive and terminal; the event body is written once, under the
lease; attempts never decrease and grow by one per claim; a claim needs the
record to be due; a retry is due later; the snapshot never changes; records
are kept. The state is derived from the columns (`published_at`, `failed_at`,
`lease_token`), tied together by `invoice_issue_outbox_state_check`.

### SM-14 Invoice payment (Neon `invoice.payment_status`) — DB (0049)

`pending` → `paid`, once. A paid, issued invoice keeps its payment method,
reference and paid time. `refunded` is never entered: a refund is a credit
note (SM-4) and the invoice stays as issued.

### SM-10 Snapshots and roster (D1) — was code

Roster revision only grows (a replay must carry the same body hash). Collection,
coverage and settlement snapshots only move to a newer observation. Issued
invoices, register facts, line facts, archives, reviews, approvals, exports and
receipts never change (the single allowed change: `has_split_payment` 0 → 1).

### SM-11 Bank line match (D1 0037) — built

`unmatched` → `matched` (to a deposit, a supplier payment or a refund payout) →
`unmatched` (unmatch, with a reason). One active match per line and per target.

- A line's state is its active row in `invoice_statement_match`; rows are never
  edited except to end them once (`unmatched_by`, `_at`, `unmatch_reason`), and
  never deleted. A line can be matched again after an unmatch.
- Targets come from the view `invoice_statement_match_target`: active cash
  deposits (credits, dated by `credited_on`), non-cash supplier payments and
  refunds paid back by bank (debits). The trigger accepts a match only by the
  branch Owner or Manager, to a target of the line's branch with the same
  direction and amount, dated on or before the line.
- A matched deposit or supplier payment can't be voided. The month lock applies
  by the line's posting month, to matching and unmatching alike.
- Suggestions are computed on read (same branch, direction, amount, date on or
  before; the deposit with the line's reference and date first); nothing is
  matched without a person confirming it. Rejected: a derived "possible match"
  join treated as a match.

### FD-5 detail: cash refunds in the cash close (D1 0037) — built

- View `invoice_cash_refund_day`: refunds paid out in cash, by the invoice's
  branch and the payout date.
- A count's `refunds_paise` must be at least that day's total; an approval needs
  the same, so a refund paid after the count sends the day back to be counted.
- A cash payout on a day whose latest count is approved must already fit inside
  that count's refunds; otherwise the day is counted again first.
- Rejected: strict equality (refunds paid before the portal had requests for
  them exist), and refusing every payout on an approved day (it would block
  refunds a count already includes).

### SM-12 Journal entry (D1 0038) — built

`posted` → `reversed` (by its reversing entry); balanced (sum of debits = sum of
credits, both > 0); corrections are reversing entries; entries dated in a
closed month are refused.

- Only manual entries are stored (`invoice_journal_entry`, lines as one JSON
  array so an entry is balanced the moment it exists). The journal of the
  documents is derived on read (`src/books-ledger.ts`, FD-6).
- Posted by the branch Owner (the Developer included). Lines post only to
  accounts open to manual entries: output GST, revenue and sales returns come
  only from tax documents (FD-1).
- A reversal mirrors its entry line for line, once (unique index), at the same
  branch, on or after its date; a reversal isn't reversed.
- D1 0039: output CGST and SGST take manual debits only, for GST paid to the
  government; only a reversal credits them back, so output tax still arises
  only from documents.
- Balances brought forward (D1 0039) are D1 sums over everything before the
  month, split at the financial year's start, put through the same posting
  rules as the journal (`aggregateDocuments` is the reference). A split
  payment's tenders are saved at ingest (`invoice_payment_tender`) so the sums
  need no R2 reads; older invoices are indexed from their record on first read.
  The balance sheet shows the year's profit apart from earlier years'; no
  year-end entry closes it to capital (the CA's job).
- Rejected: storing a copy of the derived journal (it would drift from the
  documents), editable entries, and caching closed months' totals (late
  documents reach closed months, FD-7, so a cache would need invalidation on
  every document table).

### SM-13 Discussion thread (D1) — new

`open` → `resolved` → `reopened` → `resolved`; comments are append-only;
anyone with access to the record may comment, the CA included.

## 6. Decisions adopted (defaults; revisit if the user objects)

- **FD-1** Credit notes are issued by Neon through a signed portal → Admin
  command; the portal never numbers a tax document.
- **FD-2** Refund decisions stay with the branch Owner or the Developer.
- **FD-3** Credit-note reasons supported: deficient service and excess charged
  (both reduce GST under s.34). A goodwill refund without either reason needs
  the CA and is out of scope.
- **FD-4** Gems: a credit note takes back the unspent gems its invoice no
  longer earns (the earn rule applied to the invoice total net of its credit
  notes); gems already spent are not clawed back, and are taken back if they
  come back unspent (SM-15).
- **FD-5** A refund is paid out in the original tender unless the Owner records
  otherwise; cash payouts feed the day's cash close (detail under SM-11 above).
- **FD-6** Books are derived from documents at read time first (no second copy
  of the truth); a stored journal only for manual entries.
- **FD-7** Late documents never bounce: a closed month stays closed and lists
  the documents that reached it after its close for review (a derived view, SM-8).
- **FD-8** Discussions send no email or push yet; the dashboard shows each
  branch's open count. A digest of new replies is a later slice.
- **FD-9** A membership refund is a refund of unused minutes: every credit note
  on a membership purchase gives up the minutes its share of the invoice
  bought, and only unused minutes can go (SM-16). A price correction that keeps
  all the minutes isn't a credit note here (it would change the per-minute
  value settlement uses); refund the unused minutes and sell a new membership.
- **FD-10** GSTR-1 covers what a salon issues: unregistered customers served
  where the branch is, so every supply is intra-state B2C small (Table 7) with
  the GSTIN's state as place of supply, the SAC summary is Table 12's B2C part,
  and Table 13 lists each invoice and credit-note series. Credit notes on B2C
  small supplies are netted in Tables 7 and 12 of their month. Nil-rated lines
  (Table 8), B2B and exports aren't prepared; a month with any of them, with
  test (provisional) documents, invoices needing review, a missing or stale
  Admin billing check, credit notes still on their way from Admin, numbering
  gaps or negative net values is shown but its JSON isn't offered. The JSON
  hasn't been validated against the GST portal: the CA imports it into the
  offline tool and checks it there.
- **FD-11** The CA's working files, each download recorded with its hash (D1
  0039): GSTR-3B Table 3.1(a) from the same figures as GSTR-1 (invoices less
  the month's credit notes; no integrated tax, Table 3.2 or cess for a salon's
  intra-state B2C supplies), offered like the JSON once nothing blocks the
  month, with input tax credit left to the CA from GSTR-2B; and each branch's
  month journal as CSV, one row per line in paise. GSTR-3B takes no negative
  value, so a month whose credit notes exceed its invoices is flagged.
- **FD-12** Backups leave the portal's resources nightly (02:15 IST): a D1
  snapshot read with a D1 Read token through the query API (not the export
  API, which needs broader permission and blocks the database), restored and
  checked before and after upload, and an add-only mirror of the R2 records
  to `rgss-backups`. 35 nightly snapshots plus the first of every month are
  kept (GST records: 72 months). Rejected: a Worker cron dump (CPU limits, and
  the same credentials could delete it).

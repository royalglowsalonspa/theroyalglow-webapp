# Finance platform: tasks

Design: [design.md](design.md). Work happens in the main checkout on
`feat/invoice-portal-admin-control` (no worktrees). Nothing here is committed,
deployed or migrated on a shared database until the user asks.

Legend: [x] done and tested · [~] in progress · [ ] not started.

## Phase 0: consolidate

- [x] Move the invoice-portal work from `.worktrees/invoice-portal` into the main
  checkout; back up the old main-checkout state to local branch
  `backup/main-checkout-2026-12-01`; remove the nested worktrees.
- [x] Re-verify in the main checkout: typecheck 11/11, Worker runtime 31/31
  (full unit suite 327 files / 3530 tests passed just before the move).

## Phase 1: explicit state machines for what exists (D1)

- [x] Transition tables in `apps/invoice/src/state-machines.ts` (SM-1, SM-2,
  SM-3 decision part, SM-6, SM-7, SM-10, access sync).
- [x] D1 migration `0032_explicit_state_machines.sql`: triggers enforcing every
  machine above; views `invoice_cash_day_state`, `invoice_supplier_bill_state`;
  fixture escape `invoice_state_fixture` for tests only.
- [x] `test/state-machines.test.mjs` (node:sqlite, all D1 migrations): every
  allowed transition passes, every other one is refused (9 tests); wired into
  `test:runtime`.
- [x] Runtime scenarios 31/31 with the triggers in place; the runtime test's
  direct fixture writes now go through `stateFixture`. A D1 export restores with
  the triggers (they are exported after the data).

## Phase 2: refunds and credit notes end to end

- [x] Shared contracts: `packages/types/src/credit-note.ts` (command, document,
  response with refusal codes).
- [x] Credit-note arithmetic `prepareCreditNote` (business, pure): proportional
  share across lines, cumulative proration so credits never overshoot any part
  of a line and a fully credited line reverses exactly; 7 tests.
- [x] Neon 0047 (tables) + 0048 (custom guards: immutable, gap-free series
  `{prefix}/CN{FY}/{seq}`, lines only with their note, deferred whole-document
  check with an invoice lock); queries `credit-notes.ts`; customer lifetime value
  net of credit notes. Verified in PGlite: 49 migrations, 18/18 checks (issue,
  replay, refusal, exact close, immutability, raw over-credit refused).
- [x] Admin: `POST /api/invoice-portal/credit-notes` (signed with
  `INVOICE_COMMANDS_SECRET`, source `INVOICE_COMMANDS_SOURCE`), policy `portal`,
  outside the session middleware; lib `issuePortalCreditNote`; route and lib tests.
- [ ] Neon has not been migrated: 0046–0053 are applied nowhere yet. Another
  session's branch `feat/state-machines` (`.worktrees/state-machines`) also has
  an unapplied `0046_state_transition_guards`; whichever merges second
  regenerates its migrations on top of the other (see memory
  `parallel-sessions-migration-numbering`).
- [x] Worker D1 0033: refund `state` machine (8 states) with facts per state,
  `invoice_credit_note_command` (SM-5), `issued_credit_note` + `credit_note_line_fact`
  (immutable, must match the pending request); no circular FK so D1 exports
  restore. Exhaustive node:sqlite tests (refund 56 pairs, command 30 pairs).
- [x] Worker code: `src/credit-notes.ts` (pinned signed request, claim/lease,
  retry with backoff for a day then failed, refusal, store document in R2 +
  facts), refund page (approve with reason, withdraw, ask again, record payout,
  CN link), credit-note PDF template + `/portal/credit-notes/:id/pdf`, cron sweep.
  Runtime scenario with a fake Admin: issued, PDF, payout, retry, refusal,
  withdrawal (runtime 32/32 + state machines 11/11).
- [x] Config: Admin `INVOICE_COMMANDS_SOURCE`/`INVOICE_COMMANDS_SECRET` (env,
  .env.example, sst.config.ts opt-in, deploy-aws.yml var); Worker secrets
  `INVOICE_COMMANDS_URL`, `INVOICE_COMMANDS_SECRET` (README).
- [x] Credit-note email to the customer: an SM-1 operation `credit-note:<id>` on
  the invoice (D1 0033 `invoice_delivery.credit_note_id`, one open email per
  document), queued when a reviewed credit note with a customer address is
  stored, sent with the credit-note PDF and `buildCreditNoteEmailHtml`; a test
  (provisional) credit note is never emailed. Runtime scenario checks the
  subject, recipient and PDF attachment.
- [x] Monthly GST review shows the month's credit notes (reviewed/provisional,
  by branch, GSTIN, SAC and rate) and net reviewed GST; CA credit-note register
  CSV `/portal/reports/credit-notes.csv` (one row per credited line, branch-scoped).
- [x] The month close package includes credit notes (package v2: frozen
  credit-note register, totals, net reviewed GST, document counts); the
  credit-note CSV export is audited with the served file's hash (D1 0036
  `invoice_report_export`). Month close (D1 0035) now also requires the closing
  draft to hold every invoice and credit note of the month, and lists late
  documents by rowid watermark, so none is missed whatever its clock read.
  Tests: D1 machine suite 18/18, runtime 34/34.
- [x] The GSTIN close (across a GSTIN's branches) shows each version 2 draft's
  credit notes and net GST (`readGstinDraftTotals`); older drafts say they
  predate credit notes. Runtime scenario asserts the net line.
- [x] Admin billing shows an invoice's credit notes and the net after them
  (`GET /api/billing/[id]` → `creditNotes`, `listInvoiceCreditNotes`; page and
  route tests).
- [x] Neon monthly GST summary (Job 6) net of the month's credit notes, with
  `credit_note_count`, `credited_taxable_value_paise`,
  `credited_gst_amount_paise` (0050); the daily and weekly sales reports list
  each branch's credit notes of the period and the net (and the Developer's
  summary across branches). PGlite + report unit tests.
- [x] Gems reversal on credit notes (FD-4, SM-15): `reversed` gems movement
  (0051), exact-amount guard, final rows, nothing left owed at commit (0052);
  written in the credit-note transaction and again when spent gems of the batch
  come back (`returnGemsStatements`). Customer gems history shows "Reversed";
  Admin invoice page shows the gems a credit note took back. PGlite: credit,
  cap at unspent, later return, refusals.
- [x] Membership purchase refunds (FD-9, SM-16): `membership_surrender` and
  `spa_membership.surrendered_minutes` (0051), guards and auto-cancel (0053),
  refusal `minutes_in_use`; free minutes everywhere (business guard, queries,
  Admin list/detail/customer tab, customer page, settlement snapshot) count
  refunded minutes. PGlite: full refund cancels, partial refunds, refusal when
  minutes are in use, wrong size, edits, missing surrender.

## Phase 3: month close as a locking period (SM-8)

- [x] D1 0035: append-only `invoice_month_close_event` (closed / reopened,
  alternating, gap-free, by the branch Owner; close needs the IST month ended
  and "reviewed" as the latest feedback on the latest draft; reopen needs a
  reason), views `invoice_month_close_state` and
  `invoice_month_close_late_document` (documents received after the close, the
  derived "needs review"). Lock triggers on cash counts, approvals, deposits
  and their voids, supplier bills and payments and their voids, refund
  payouts, close drafts and CA feedback.
- [x] Monthly close page: status, close / reopen forms for the Owner, late
  documents; draft save and feedback check the lock before writing R2. Any
  machine refusal anywhere answers 409 with its reason (`machineRefusal` in
  `app.onError`) instead of 503. Tests: D1 (alternation, every guard, every
  lock, late documents) and a runtime scenario.

## Phase 4: GSTR-1 export

- [x] `buildGstr1` (@rgss/business, pure): Tables 7 (B2C small, intra-state),
  12 (SAC summary, B2C) and 13 (documents issued, per series) net of credit
  notes, in the published GSTR-1 JSON layout; problems for negative nets,
  nil-rated lines, unrecognised numbers and gaps. 6 unit tests.
- [x] Worker `/portal/reports/gstr1` (page), `/gstr1.json` (only when nothing
  blocks the month: test documents, invoices needing review, missing or stale
  Admin billing check, credit notes still pending, problems) and `/gstr1.csv`
  (working papers). The reader must hold every branch that issued under the
  GSTIN. Every download recorded in `invoice_report_export` with the file's
  hash (D1 0036). Runtime scenario: blocked month, clean month JSON contents,
  audit rows, branch access, bad GSTIN, current month refused.
- [ ] Validate the JSON in the GST offline tool with the CA (not possible here).

## Phase 5: discussions (SM-13)

- [x] D1 0034: `invoice_discussion_thread` (one per record per branch, or a
  general topic; the subject must be a record of the branch the starter sees),
  `invoice_discussion_entry` (comment / resolved / reopened, gap-free order,
  author's own role, only the roster's Developer as Developer; kept as
  written), view `invoice_discussion_state`. Exhaustive node:sqlite tests.
- [x] `src/discussion-page.ts`: list (branch and state filters), record link
  (`/portal/discussions/about/:kind/:subject?branch=`, derived v8 thread id so
  two starters land in one thread), thread page, reply / resolve / reopen /
  reopen-and-reply. Links from the dashboard (open count), invoice search,
  refund requests, cash day, supplier bill and monthly GST review. Runtime
  scenario: CA starts, Owner and Developer reply, resolve, refused reply,
  reopen-and-reply, other branch sees nothing, escaped text.
- [ ] Email or digest notification of new replies (FD-8: none yet; the
  dashboard shows the open count).

## Phase 5b: cash and bank reconciliation

- [x] Bank line match (SM-11, D1 0037): table `invoice_statement_match`, view
  `invoice_statement_match_target` (active deposits as credits; non-cash
  supplier payments and refunds paid back by bank as debits), triggers for fit
  (branch, direction, amount, dated on or before the line, Owner or Manager),
  the month lock, end-once with a reason, kept rows, and no voiding of a
  matched deposit or payment. `statement-store.ts` and `statement-page.ts`:
  suggestions (the deposit with the line's reference, date and amount first),
  match and unmatch forms for staff only, CA read-only. The bill page and the
  cash-close page show the match instead of the void form. Machine test and
  runtime scenario pass (Worker suites 56/56 on 01/12/2026); README and
  design.md updated.
- [x] Cash refunds in the cash close (FD-5, D1 0037): view
  `invoice_cash_refund_day`; a count names at least the day's refunds paid out
  in cash from the portal, an approval needs the same, and a cash payout on a
  day whose latest count is approved must already be counted. The cash-close
  page shows the day's cash refunds and prefills them; the save and approve
  routes explain a refusal, and the refund form warns. Machine test and
  runtime scenario pass; README and design.md updated.

## Phase 6: books (SM-12)

- [x] D1 0038: chart of accounts `invoice_ledger_account` (22 accounts, fixed),
  `invoice_journal_entry` with triggers (Owner only, balanced, manual accounts,
  reversal mirrors once, month lock, never changed or deleted).
- [x] `src/books-ledger.ts`: journal derived from invoices (per tender),
  credit notes, refund payouts, approved cash-count variances, deposits,
  supplier bills and payments; trial balance of the month; P&L. Test invoices
  and credit notes are left out and counted.
- [x] `/portal/books`: P&L, trial balance, journal, manual entry and reversal
  forms for the Owner; Managers and the CA read. Tests: `test/books.test.mjs`
  (derivation), two machine tests, a runtime scenario.
- [x] D1 0039: balances brought forward (D1 sums before the month, split at
  1 April, checked against `aggregateDocuments` across random document sets),
  balance sheet at the month's end, split tenders saved at ingest
  (`invoice_payment_tender`, older invoices indexed on first read), GST paid as
  a manual debit to output GST, the journal CSV (`journal_csv`, the
  `invoice_report_export` table rebuilt to widen its kinds).
- [x] GSTR-3B Table 3.1(a) on the GSTR-1 page and its audited working paper
  (`gstr3b_csv`, FD-11); `packages/business/src/invoicing/gstr3b.ts`.
- [x] Nightly backup outside the portal (FD-12): `.github/workflows/invoice-backup.yml`,
  `scripts/backup/invoice-d1-snapshot.ts`, `invoice-d1-restore-check.ts`,
  `invoice-r2-mirror.sh`. Not run against Cloudflare yet: it needs the
  variables and secrets in the app README.
- [ ] Books by GSTIN across branches (only matters when branches share a
  registration).

## Phase 7: Neon outbox and payment machines (SM-9, SM-14)

- [x] Neon 0049: CHECK tying the outbox columns to its states and a transition
  trigger (claim only when due, one attempt at a time; same lease pins the first
  body only; finish as published, failed or a later retry; terminal states and
  the snapshot never change; rows kept). Invoice payment `pending → paid` once;
  a paid, issued invoice keeps its payment facts; `refunded` is never entered.
  PGlite: the real outbox queries pass, every other change refused (21/21).
  Live suites that build an unpaid invoice now do it under `rgss.ledger_fixture`.

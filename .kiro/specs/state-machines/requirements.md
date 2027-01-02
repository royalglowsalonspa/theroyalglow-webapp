# Requirements: explicit lifecycle state machines

The lifecycle guards were first installed on Neon `dev` as
`0046_state_transition_guards`. The canonical migration is
`0054_state_transition_guards`, after the existing invoice migrations. It
reapplies the same SQL on `dev` and installs the guards on the other branches.

## Background

Several status columns had lifecycles that existed only as conditions spread across
routes, queries and jobs: `booking.status` (8 admin and web routes, 4 query files and
2 jobs), `spa_membership.status` and `branch.status`. Nothing in the database stopped
an illegal move from any writer, such as completed → pending. A shut-down branch could
be reopened through `PATCH /api/branches/[id]`. Lead, waitlist and leave moves were
declared, but the admin lead screen kept its own copy, which had drifted and hid
new → booked, and the waitlist table lived in an admin API folder.

## User request (01/12/2026)

- R1. Find every implicit state machine in the app and fix it.
- R2. Fully regression-test real scenarios with synthetic data before committing.

## Requirements

- S1. Each lifecycle is one declared table of allowed moves in `@rgss/business`. Routes
  decide allowed actions from it instead of their own status lists.
- S2. The database refuses a move the table doesn't allow, whoever writes it: routes,
  jobs, scripts or direct SQL. A refusal names the machine
  (`<machine>_status_transition`).
- S3. The SQL and the tables can't drift apart unnoticed: a unit test compares them.
- S4. Existing behavior is kept wherever it was already a rule: compare-and-set writes,
  error messages and status codes stay as they were.
- S5. Invoice, payment and invoice-outbox states are out of scope (another session
  owns them). Write-once records (reassignment resolutions, realtime revocations,
  notifications) and on/off flags aren't lifecycles and stay as they are. Membership
  minute holds keep their own guard (migration `0026`).

## Decisions taken as recommended defaults

- D1. A shut-down branch is never reopened: the enum documents shutdown as permanently
  closed, and a shut-down branch can only be deleted. The edit API answers 409.
- D2. An operational or temporarily closed branch doesn't go back to opens_soon.
- D3. Admin "Mark no-show" stays limited to confirmed bookings; pending bookings are
  closed by the pending-booking closeout job (Job 21). The table allows both moves.
- D4. A membership session must start before it completes (already enforced by
  `0026`); the guard now refuses confirmed → completed for sessions by name.

## Acceptance

- A1. Every status move made by the existing flows still succeeds: unit suite, the live
  database suites and the admin browser journeys pass with the guard applied.
- A2. Illegal moves are refused in the database with the machine's constraint name
  (checked on Neon `dev`).
- A3. The lead detail page offers exactly the moves the server allows.

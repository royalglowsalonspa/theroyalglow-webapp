# Design: explicit lifecycle state machines

Requirements: [requirements.md](requirements.md). Column-by-column rules:
[database schema, lifecycle guards](../../../knowledge-base/database-schema.md#lifecycle-guards-migration-0046_state_transition_guards).

## 1. Tables in `@rgss/business`

`TransitionTable<S>` (`packages/business/src/state/transitions.ts`) maps each state to
the states it may move to; a terminal state maps to `[]`, and a move to the same state
is never a transition. `canTransition` and `transitionPairs` work on any table.

| Machine | Table | Module |
|---------|-------|--------|
| booking | `BOOKING_STATUS_TRANSITIONS` | `booking/status.ts` |
| membership session | `MEMBERSHIP_SESSION_STATUS_TRANSITIONS` | `booking/status.ts` |
| SPA membership | `SPA_MEMBERSHIP_STATUS_TRANSITIONS` | `membership/status.ts` |
| branch | `BRANCH_STATUS_TRANSITIONS` | `branch/status.ts` |
| lead | `ALLOWED_LEAD_TRANSITIONS` (existing) | `lead/status.ts` |
| waitlist | `WAITLIST_STATUS_TRANSITIONS` (moved from the admin API folder) | `waitlist/status.ts` |
| leave | `ALLOWED_LEAVE_TRANSITIONS` (existing) | `scheduling/leave-status.ts` |

Helpers: `isBookingTransitionAllowed(from, to, { membershipSession })`,
`isBookingUnstarted(status)` (pending or confirmed: can still be moved or cancelled),
`isMembershipTransitionAllowed`, `isBranchTransitionAllowed`, `branchTransitionRefusal`
and `isWaitlistTransitionAllowed`.

## 2. Routes

- Admin bookings: approve (`[id]` PATCH), reject, start, cancel and complete check
  `isBookingTransitionAllowed`; admin and customer reschedule check
  `isBookingUnstarted`. Messages and status codes are unchanged.
- `isCustomerCancellable` (customer cancel) reads the booking table.
- Branch PATCH refuses a status the branch table doesn't allow with 409 before any
  write: "<branch> is shut down permanently and can't be reopened."
- The waitlist route's guard delegates to the shared table.
- `packages/db` can't import `@rgss/business`, so its query-level checks stay as
  compare-and-set guards; the database trigger backs them.

## 3. Database (`0046_state_transition_guards`)

- `public.state_transition_allowed(machine, from, to)`: an IMMUTABLE SQL function over
  one `VALUES` list of every allowed `(machine, from, to)` triple.
- `public.refuse_illegal_state_transition()`: a trigger function taking the machine
  name and the status column. It reads both values through `to_jsonb(OLD/NEW)`, so one
  function serves every table, and raises `check_violation` with constraint
  `<machine>_status_transition` and the row id in DETAIL.
- `BEFORE UPDATE OF <column>` row triggers, each `WHEN (OLD.<column> IS DISTINCT FROM
  NEW.<column>)`. On `booking`, `booking_status_transition` fires for non-session
  bookings and `membership_session_status_transition` for sessions
  (`coalesce(NEW.is_membership_session, false)`).
- The migration is re-runnable (`CREATE OR REPLACE FUNCTION`, `DROP TRIGGER IF EXISTS`).
- BEFORE triggers run before the `AFTER` hold trigger from `0026`, so a refused session
  move now reports `membership_session_status_transition` instead of
  `membership_session_started`. No application code matched the old name; the live
  hold suite expects the new one.

## 4. Parity and tests

- `apps/admin/src/lib/api/state-transition-guards.test.ts` (node environment) reads
  the migration, extracts every triple and compares it with `transitionPairs` of the
  seven tables, and checks a trigger exists for each machine.
- `packages/business/src/state/transitions.test.ts` covers the rules the routes rely
  on: terminal states, session start before completion, no cancel/reject/no-show under
  way, customer cancellation, final memberships and permanent shutdown.
- `branches-routes.test.ts`: the status race uses a legal move; a new case checks that
  a shut-down branch isn't reopened and nothing is written.
- `packages/db/src/queries/state-transition-guards.integration.test.ts` (live): the
  deployed `state_transition_allowed()` allows exactly the committed pairs for every
  value of every status enum, and each trigger passes the lifecycle's moves, refuses
  others by name and ignores an update that keeps the status. Synthetic rows at two
  throwaway branches, removed in one transaction with zero residue proven.
- `membership-holds.integration.test.ts`: refused session moves now report
  `membership_session_status_transition`.

## 6. Verification (01/12/2026, Neon `dev` with `0046` applied)

- Unit suite: 3,514 of 3,515 passed; the one failure, a Renovate config test, passed
  alone (57/57) and doesn't touch this change.
- Live database suites: 441 passed, 0 failed; then the new guard suite, 7 of 7. The
  skipped tax and membership-history rehearsals need CI's loopback database.
- Admin browser suite against the dev server, with the booking-change, membership-session
  and catalogue write journeys: Receptionist, Developer and Owner. Every journey passed,
  some on a re-run after cold-compile timeouts on the first request to a route.
- `people-writes.spec.ts` (role changes, untouched here) is stale since PR #315: it waits
  for `PUT /api/staff/[id]/services`, but the edit dialog now saves through one PATCH,
  and its Remove step then times out. Left for a separate fix.

## 5. Migration numbering

The invoice session holds unapplied `0046_invoice_portal_access`, `0047_credit_notes`
and `0048_credit_note_guards` (generated 30/11 12:39 and 01/12 03:38 UTC). This
migration's journal `when` is 29/11 11:00 UTC: after `0045` (28/11 10:58) and before all three. Their
`when` values are later than every applied migration on Neon `dev`, so Drizzle still
applies them there. The PR merged second renumbers its migrations after the other's.
Whichever order is chosen, each migration's `when` must stay later than the migration
before it in the journal; see the repository memory note on parallel sessions.

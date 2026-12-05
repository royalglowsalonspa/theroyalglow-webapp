# Design: admin-managed invoice portal access and invoice email hand-off

Requirements: [requirements.md](requirements.md).

## 1. Access: Admin is the only source

```text
Admin (Neon)                                     Invoice portal (D1)
branch.owner_user_id / manager_user_id  ┐
branch_accountant (new, per branch)     ├─ roster v2 ─▶ invoice_grant (whole set)
user.role = 'developer'                 ┘  (signed)     invoice_staff_assignment
branch.name                                             invoice_access_branch.name
                                                        invoice_roster_state.developer_email
```

### Neon (migration `0046_invoice_portal_access`)

- `branch_accountant (branch_id, email, name, added_by, created_at)`, primary key `(branch_id, email)`, cascades with the branch. Email is stored trimmed and lower-case (check constraint).
- `invoice_portal_branch (branch_id, automatic_email_from, updated_by, updated_at)`: when the invoice portal took over the branch's customer invoice emails; null means Admin sends them.
- Writes and their `audit_log` rows are one statement each (`packages/db/src/queries/invoice-portal-access.ts`). The 10-per-branch cap is checked in that statement; concurrent adds can pass it together, so the roster publisher sends only the earliest 10.

### Roster version 2 (`packages/types/src/invoice-roster.ts`)

`{ version: 2, type: 'staff.roster', source, revision, developer, branches: [{ id, name }], assignments: [{ branchId, email, role }] }`, at most 128 KiB, 100 branches, 1,200 assignments, 10 accountants per branch, one role per person per branch, and the Developer never also an assignment. `buildInvoiceStaffRoster` (`packages/business/src/invoicing/portal-roster.ts`) keeps the higher role when someone holds two (Owner, then Manager, then accountant). Owners, Managers and the Developer count only with a verified email, a linked Google account and no ban, as before.

The Worker refuses version 1. Deploy the Worker and Admin together (section 3).

### Publishing

- `publishInvoiceStaffRoster` (`apps/admin/src/lib/invoices/staff-roster.ts`), used by the job `/api/jobs/invoice-staff-roster` (15-minute opt-in schedule, unchanged).
- `queueInvoiceAccessSync` enqueues that job at once after an Owner or Manager change (`changeBranchRole`) and after a CA is added or removed (`/api/invoice-access`). Both are best-effort; the schedule repairs a lost message.

### Worker (D1 migration `0031_admin_managed_access`)

- `staff-roster.ts` replaces `invoice_grant` with the roster in one D1 batch gated on the revision: audit removals, role changes and additions (`actor = 'system:staff-roster'`), then delete, update, insert, then the assignments, then the watermark with `developer_email`.
- The view `invoice_effective_grant` gives the Developer an `owner` row at every registered branch and drops any other grant they hold, so joins never duplicate. `invoice_settlement_access` is recreated over it.
- `ACCESS_DEVELOPER_EMAIL` only bootstraps sign-in: it stays on the Cloudflare Access allowlist so the Developer can open `/portal/access` before the first roster. All data access comes from the roster. Set it to `katbose.dev@gmail.com`; the access page warns when it differs from Admin's Developer.
- Sign-in accepts any Google address (`invoicePortalEmail`), so the Access allowlist sync accepts non-Gmail rules too.
- The developer-only lockouts in the finance stores are gone; owner checks cover the Developer through the view.
- `POST /portal/access` (typed grants) is removed. `POST /portal/access/settlements` stays for the branch's Owner or the Developer.

## 2. Invoice email hand-off

```text
checkout / membership sale (one Neon batch)
  ├─ invoice + lines + invoice_issue_outbox snapshot
  │    automaticDeliverySource set when invoice_portal_branch.automatic_email_from <= tax point
  └─ after commit: enqueue /api/jobs/invoice-outbox (now) + the 15-minute schedule as backstop
        └─ POST /internal/v1/invoice-events (signed, Access service token)
              └─ Worker: R2 snapshot + D1 register + delivery row, one batch
                    └─ ctx.waitUntil(dispatchInvoice) → InvoicePdf DO renders → Resend
                         (failure: the five-minute sweep retries the same pinned request)
```

- The sender is decided inside the issuing statement (`packages/db/src/queries/invoice-issue.ts`): reviewed, paid, a customer email, and either a service invoice of a completed booking or a membership purchase without a booking, at a branch whose `automatic_email_from` is at or before the tax point. Admin passes only the portal source name (`selectAutomaticInvoiceDelivery`), and only when a publisher is configured. This makes a concurrent change of sender unable to split one invoice.
- The Admin `invoice-pdf` job still renders a PDF for Admin's billing page and skips its own email for portal-owned invoices (unchanged).
- The Worker queues the initial email for the same two invoice types (`isAutomaticDeliveryEligible`) and starts it in `waitUntil`. `INVOICE_DISPATCH_ON_INGEST=false` turns the immediate start off; the sweep still sends.
- The email body is `buildInvoiceEmailHtml` from `@rgss/business`, the message Admin sends today, plus a plain-text copy. The attachment is `<invoice number>.pdf` (`invoiceFileStem`).
- A changed request body for an operation pinned before this release makes that operation `uncertain` instead of sending twice (existing safeguard). Staging and production have no pinned automatic operations: email has never been on.

## 3. Rollout order

1. D1: apply `0031_admin_managed_access.sql` to staging, then production.
2. Neon: apply `0046_invoice_portal_access` through `migrate.yml`, `dev → test → pprd → prod`.
3. Deploy the Worker (it accepts only roster v2), then Admin, the same day; the roster job fails with 400 in between, and access stays as it was.
4. Set the Worker's `ACCESS_DEVELOPER_EMAIL=katbose.dev@gmail.com` and confirm `/portal/access` shows Admin's Developer.
5. Register the two opt-in schedules (`invoice-staff-roster`, `invoice-outbox`) and set the `INVOICE_ROSTER_*` and `INVOICE_EVENTS_*` variables and secrets. Remove any `INVOICE_AUTOMATIC_EMAIL_*` GitHub variables.
6. Turn on the Worker's email (`INVOICE_EMAIL_ENABLED`, `RESEND_*`) and the Resend webhook, then switch one branch in Users & Roles → Invoice portal and watch one real invoice end to end before the next.

## 4. Tests

- Worker runtime suite (`test:runtime`): roster v2 import, audit and revocation; read-only access page; Developer access to every page; Workspace-domain CA; immediate dispatch, branded body and filename; membership purchase emailed; ₹0 session not queued.
- Admin: `/api/invoice-access` route test, roster job test, checkout and membership hand-off, outbox membership case, Users & Roles panel component test.
- Business: `buildInvoiceStaffRoster`.
- Not run: live Neon or D1 migrations, hosted Worker, real Resend or Cloudflare Access.

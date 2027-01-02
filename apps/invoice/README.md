# Royal Glow invoice portal

This Cloudflare staging foundation accepts a signed issued-invoice event, saves an immutable snapshot in R2, and indexes the invoice in D1. An owner, manager, or accountant can view the count, total and latest 15 invoices received for an IST issue month, filter by an assigned branch, and search by booking or invoice identifier. A private PDF download renders with Takumi in a SQLite Durable Object on a cache miss.

`@rgss/invoice` also contains the [existing signed Node renderer](NODE-RENDERER.md) under `src/node`. It builds independently for the existing checkout service and container recovery. The Cloudflare Worker uses `src/worker.ts` and builds to `dist/worker`. The Node renderer builds to `dist/node`. The [Cloudflare build plan](../../design/invoicing-modernization-plan.md) is the source for shared product requirements and rollout.

## Download the CA invoice register

On **Invoice dashboard**, apply an issue month and branch, then choose **Download invoice register (CSV)**. Owners, managers, and accountants can export their assigned branches. The file includes invoice and booking references, issue dates in IST, saved issuer GSTIN, tax review status, payment method and status at issuance, and exact integer-paise amounts. Customer names and contact details are excluded. The export runs in a SQLite Durable Object and accepts up to 2,000 invoices per download. If an all-branch selection exceeds that limit, export each branch separately.

Each row identifies when its register facts first reached D1. Older invoices whose facts have yet to be projected retain their recorded issue date and total. They are marked `missing` with blank detail fields. An exact signed replay can add the missing facts without issuing an invoice or queuing email. Coverage is limited to invoices received by this portal. The register reports saved issuance facts. Current collections, refunds, and GST filing totals need their own data and checks.

Apply D1 migration `0010_invoice_register.sql` and deploy the Worker with the `InvoiceRegister` Durable Object binding. Each successful download records its actor, selection, generation time, latest receipt in scope, row and missing-fact counts, and total in paise. The download's `X-Invoice-Report-Id` header identifies that audit record.

### Download the line-tax register

Choose **Download line-tax register (CSV)** for the same branch and IST month. Join the two files by `invoice_id`. Each saved line includes its description, quantity, SAC, rate in basis points (`1800` means 18%), tax version when recorded, and amounts in integer paise. `line_amount_paise` is the saved tax-inclusive line amount before its discount. GST amounts are shown separately. The file excludes buyer and staff details.

An invoice with no saved line facts has one `missing` row with blank line fields. A saved line whose SAC, rate, or tax amounts are unavailable is `incomplete`. Saved zeros and provisional tax review status are preserved. Both CSVs are based on the invoices received by the portal and support CA review. GST filing and collection reconciliation require their own checks.

Apply D1 migration `0011_invoice_line_tax.sql` before deploying this Worker. The export uses the existing Durable Object, with a limit of 2,000 invoices and 5,000 rows per download. The audit records the invoice total once per invoice, line and missing-fact counts, and the latest line projection receipt in the selection. Exact signed replay can fill missing line facts while preserving previously saved values and email history.

A local 31-day rehearsal at 50 invoices a day in one branch exported all 1,550 invoices and 4,650 lines at three lines per invoice. At four lines per invoice, the same branch month exceeded 5,000 lines. The Worker rejected the export before issuing a CSV or audit receipt.

Apply D1 migration `0030_line_tax_export_dates.sql` before deploying date-range exports. In **Monthly GST review**, use **Export tax lines by date** to download consecutive ranges when the full month is too large. Both dates are included in IST. The CSV filename and audit record carry the selected dates. Each range uses the selected month and branch scope and keeps the same per-download limits. In the 6,200-line rehearsal, October 1–15 and October 16–31 produced 3,000 and 3,200 distinct lines, respectively. Monthly close drafts still capture one full branch month.

### Review monthly GST

Select a month and branch on the dashboard and choose **Review monthly GST**. Opening the report directly defaults to the previous IST month. Owners, managers, and accountants see only their assigned branches. The report separates reviewed and provisional GST and groups saved amounts by issuing branch, issuer GSTIN, SAC, and rate. Zero-value membership usage is shown as a count.

An invoice contributes only when its saved paid-at-issue service or membership purchase facts and line amounts agree. A reviewed invoice requires a usable saved issuer GSTIN. Provisional invoices can appear in a missing-GSTIN group. Missing or inconsistent facts send the entire invoice to the review list. The newest 20 exceptions and up to 50 groups are shown, with counts for the full selection. Reports above 2,000 invoices or 5,000 joined rows require a smaller branch selection.

This report reuses migration `0011` and the existing report Durable Object. Compare coverage with the Admin reconciliation before relying on it for a close. The figures reflect saved issuance facts. The existing Neon GST baseline uses current payment status and a legacy fallback, so its period totals can differ. The CA still needs to review current collections, refund payouts, and filing adjustments separately.

The review also lists the credit notes issued in the month (CGST Act s.34(2): declared in the month of issue), reviewed and provisional, by branch, GSTIN, SAC and rate, and the **net reviewed GST** (invoices less credit notes). **Credit note register (CSV)** (`/portal/reports/credit-notes.csv`) gives the CA one row per credited line. Every download is recorded with who took it, the counts and the SHA-256 of the exact file served (D1 `0036_report_exports.sql`); the record never changes.

### Save a monthly close draft

Open **Monthly close drafts** from the dashboard or GST review. Select a branch and a closed IST month. The branch owner can save a new draft. Owners, managers, and accountants with a current grant for that branch can download the saved invoice register, line-tax register, and full JSON package. The list shows up to 25 recent versions for the selection, and saved download links still work for authorized viewers of older versions.

Apply D1 migration `0012_monthly_close_drafts.sql` before deploying the matching Worker. It records draft versions and successful download authorizations. The Worker reads the records for all three reports in one D1 batch. The package captures the issue window, receipt watermark, GST summary, and both exact CSVs and their SHA-256 hashes. Successful downloads return an `X-Invoice-Close-Sha256` header for the returned file. A repeated submission recovers the same version, including after an interrupted write. Later-issued or replayed facts can be reviewed in a new draft. Each capture supports up to 2,000 invoices, 5,000 joined line rows, and a 4 MiB package.

Since D1 `0035` and `0036`, a draft also freezes the month's **credit-note register** (one row per credited line, downloadable on its own), the credit-note totals and the net reviewed GST, and counts the invoices and credit notes it holds in the same read (package `schemaVersion` 2). Older drafts stay readable without the credit-note file.

Each draft covers one branch and invoice issuance facts available in the portal. GSTIN-wide coverage, payment and adjustment reconciliation, and filing evidence still need review. Keep `finance-evidence/monthly-close/` private and outside all PDF expiration rules. Restore these R2 objects with the D1 metadata before relying on archived versions.

Choose **Compare with current records** on a saved version to see which invoices were added, changed, or are missing from the current register. The comparison uses both CSVs and shows whether each changed invoice differs in its header facts, tax lines, or both. It reads current data for the draft’s branch and issue month and keeps the saved version intact.

**Billing source coverage** on the same page compares the saved invoice IDs and amounts with the latest published Neon check for that branch and month. It shows the source read time and any pending, failed, or uncaptured invoice counts. Equal totals can still show a difference if the IDs or per-invoice amounts differ. The check covers up to 2,000 invoices and reconciles issuance only. Portal tax and filing review have their own checks.

**Invoice numbering** flags ranges absent between observed numbers in the saved branch and IST financial year. Service invoices, membership purchases, and zero-value sessions share the branch counter. The review shows legacy formats, unrecognized numbers, and financial-year mismatches separately. Different prefixes or repeated sequence numbers are flagged for review. An apparent gap can reflect an invoice in another month or a later receipt. Use the saved CSV and the billing register to investigate. A new draft can reflect later receipts and earlier drafts preserve their original review.

### Record CA feedback

Open **CA feedback** beside a saved version. The branch owner can record feedback received from the CA as **Reviewed** or **Changes requested**, with a short note. Owners, managers, and the CA can view the feedback for their assigned branch. Each entry retains who recorded it, the time, and the checksum of the exact draft. The page shows the 25 most recent entries for that version. Record a follow-up entry when feedback changes. A new draft has its own feedback history.

### Close and reopen a month

**Month status** on the monthly close page shows whether the branch's IST month is open or closed. Once the month has ended and the CA's latest feedback on the latest draft is **Reviewed**, the branch Owner (or the Developer) can **close the month** on that draft, provided the draft holds every invoice and credit note of the month. If any arrived after the draft was saved, the page says how many and the Owner saves a new draft for the CA; a draft saved before drafts counted their documents can't close a month either. While it is closed, nothing dated inside it can be added or voided: cash counts, approvals and bank deposits, supplier bills and payments, refund payouts, close drafts and CA feedback all answer 409, enforced by D1 (`0035_month_close.sql`). Invoices and credit notes Admin issued for the month still arrive (they are legal records); the page lists any that arrived after the close, so the Owner can review them with the CA and **reopen the month** with a reason. A close records the portal's latest documents, so a late document is listed whatever its clock said. Every close and reopen is kept.

Apply D1 migration `0014_monthly_close_reviews.sql` before deploying this page. Back up the feedback table with the draft index and archived packages. The Worker verifies the private package before accepting feedback. The draft stays open for reconciliation, approval, and filing.

## State machines

Every lifecycle in D1 is an explicit machine, listed in [`src/state-machines.ts`](src/state-machines.ts) and in the [finance-platform design](../../.kiro/specs/finance-platform/design.md#5-state-machine-catalogue). D1 migration `0032_explicit_state_machines.sql` enforces them with triggers, so no route, script or console query can bypass them:

- **Invoice email** (`invoice_delivery.state`): `queued → sending → accepted | retry | failed | uncertain`, `retry → sending`; a signed provider callback moves `retry`, `uncertain` or `failed` to `accepted`, and a blocked recipient fails a queued or retrying email. A new email waits while another email of the same invoice is open or blocked. The pinned request, callback tag, provider id and first attempt never change once set, and attempts never decrease.
- **Provider outcome** (`provider_status`): never moves back a phase (sent, delayed, delivered/bounced/failed, suppressed, complained); within a phase only a newer event wins.
- **Refund request** (`state`): `requested → approved | rejected | withdrawn`, `approved → credit_note_pending → credit_note_issued | credit_note_refused`, `credit_note_issued → paid_out`. Created undecided, within the invoice total; each state carries its facts (decision, credit-note reason, the credit note tied to this request, Admin's refusal, the payout); recorded facts never change; never deleted.
- **Month close** (view `invoice_month_close_state`; no row means open): `open → closed` by the branch Owner after the month ends, on the CA's "Reviewed" as the latest feedback on the latest draft, which must hold every invoice and credit note of the month; `closed → open` with a reason. A closed month locks every record dated in it (`monthLockedTables`).
- **Discussion** (view `invoice_discussion_state`): `open ⇄ resolved`, set by the latest status entry. Entries are numbered in order; the first is the starter's comment; a comment needs an open discussion. Authors must see the branch and write in their own role (only the roster's Developer writes as the Developer). A discussion names a record of its branch.
- **Credit-note request to Admin** (`invoice_credit_note_command.state`): `queued → sending → issued | refused | retry | failed`, `retry → sending`, `failed → queued` (the Owner asks again). The pinned body never changes; `issued` and `refused` are final. An issued credit note must match its pending request (invoice, branch, amount, reason) and never changes.
- **Cash day** (view `invoice_cash_day_state`: `counted`, `approved`, `deposited`, `deposit_superseded`; no row means open): revisions are consecutive and fixed; only the latest revision can be approved, with a note for a variance; deposit evidence needs that approval and its amount, and is voided at most once.
- **Supplier bill** (view `invoice_supplier_bill_state`: `unpaid`, `partly_paid`, `paid`, `voided`): a payment needs an open bill and a date on or after it, and fits the balance; a bill is voided only with no active payment; voids are one-way.
- **Bank statement line** (D1 `0037`; its active row in `invoice_statement_match`, no row means unmatched): `unmatched → matched` by the branch Owner or Manager, to an active record of the branch with the line's direction and amount, dated on or before it; `matched → unmatched` once per match, with a reason. One active match per line and per record; a matched deposit or supplier payment can't be voided; matches are never edited or deleted, and a closed month locks them both ways.
- **Cash refunds in the cash close** (D1 `0037`, view `invoice_cash_refund_day`): a count names at least the refunds the portal paid out in cash that day, an approval needs the same, and a cash payout on a day whose latest count is approved must already be inside it.
- **Manual journal entry** (D1 `0038`, `0039`, `invoice_journal_entry`): `posted → reversed`. Posted once by the branch Owner (the Developer included), balanced, each line a debit or a credit in whole paise on an account open to manual entries (output GST as a debit only, for tax paid; only a reversal credits it); never changed or deleted. The only correction is a reversing entry that mirrors it line for line, once, at its branch, on or after its date; a reversal is not reversed. A closed month takes no entry dated in it. The chart of accounts (`invoice_ledger_account`) changes only by migration.
- **Forward only**: the access roster revision, and the collection, coverage and settlement snapshots.
- **Never changed or deleted**: issued invoices, register and line-tax facts (a register fact may only gain its split-payment flag), a split payment's two tenders (D1 `0039`: saved only for an invoice recorded as split, its own method first, together its total), originals, month close drafts, reviews and downloads, exports (`invoice_report_export`: the credit-note register, GSTR-1, GSTR-3B and journal downloads), provider receipts, send reviews, statement imports and lines, access history, cash counts and approvals.

A refused write fails with `state_machine: …` (`SQLITE_CONSTRAINT_TRIGGER`). `test/state-machines.test.mjs` runs every D1 migration in `node:sqlite` and checks that each listed transition is accepted and every other one refused; it runs with `test:runtime`.

Tests that need a historic or impossible row build it in one D1 batch that inserts a row into `invoice_state_fixture` first and deletes it last (`stateFixture` in `test/runtime.test.mjs`). Application code never writes that table: a row found there in a hosted database is a fault to investigate.

## Local verification

From the repository root:

```sh
bun install --frozen-lockfile
bun run --filter @rgss/invoice lint
bun run --filter @rgss/invoice typecheck
bun run --filter @rgss/invoice build
bun run --filter @rgss/invoice test:staging-config
bun run --filter @rgss/invoice test:runtime
bunx vitest run --project invoice
```

The runtime test uses a local workerd process, disposable D1 and R2, synthetic issued data, a test Access signing key, and a simulated Resend endpoint. It checks signature and source validation, safe replay, scoped lookup, private regeneration, and an email retry with the same request and idempotency key. Live Google sign-in, Access policy behavior, and provider delivery require staging verification.

Set `INVOICE_RUNTIME_PDF_FIXTURES=1` when running `test:runtime` to write synthetic A4 PDFs under `dist/pdf-fixtures/` for visual inspection. The fixture set covers the original layout and the pdfcn layout with 3 and 60 lines.

## Hosted staging setup

The Worker is deployed at `invoice-staging.theroyalglow.in` with a dedicated D1 database and private R2 bucket in Asia Pacific. D1 has all 28 reviewed migrations through `0029_accountant_settlement_access.sql`. The exact Google developer sign-in and anonymous portal and PDF protection have passed. Separate Service Auth policies protect the billing and roster routes. Signed synthetic invoice ingestion, exact replay and reconciliation, and roster ingestion and replay have passed. The two service tokens were denied on each other's routes. The synthetic invoice created no email operation. The hosted renderer and its R2 cache passed the synthetic checks below. The deployed Admin publisher integration remains open.

On 2026-11-28, an approved Google test identity saw exactly three synthetic branches. It could manage access for the owner branch and open the email screen for the manager branch. The accountant branch allowed booking lookup, a PDF download, monthly GST review and an invoice-register CSV download, and denied the email screen. Both the manager and accountant branches denied access management. A direct link to an unassigned branch's invoice returned 404. Booking lookup found and downloaded an archived original on the owner branch. Live revocation, unlisted Google sign-in denial and automatic policy sync still need staging checks.

Use Wrangler access scoped to the Royal Glow account, a disposable Neon branch, and an isolated `rehearsal-*` Admin stage for publisher rehearsal. Keep email and policy sync disabled until their staged checks pass.

The staging R2 lifecycle expires keys under `pdf-cache/` 180 days after upload. The default incomplete multipart cleanup rule is also active. The cache rule covers regenerated PDFs, including a new copy's upload after a cache miss. The signed `records/` snapshots, `finance-evidence/` files, and legacy `invoices/` objects use separate prefixes. Verify the expiration metadata on a synthetic staging PDF and run the cache-miss and snapshot restore checks before configuring any production expiry. [R2 lifecycle rules](https://developers.cloudflare.com/r2/buckets/object-lifecycles/)

### Hosted PDF measurements

On 2026-11-28, an isolated, temporary Worker used the app's `InvoicePdf` Durable Object, existing staging records, and private R2 cache. The two fixtures had no recipients. The probe verified missing and invalid token denial before rendering. Cloudflare reported 64 ms of probe startup time.

| Fixture | Result | Worker CPU | Renderer CPU | Renderer wall time | Client round trip |
| --- | --- | ---: | ---: | ---: | ---: |
| One line | 1 A4 page, 36,320 bytes | 3 ms | 144 ms | 1,055 ms | 3,547 ms |
| 60 lines | 4 A4 pages, 49,258 bytes | 2 ms | 284 ms | 1,321 ms | 3,906 ms |

Both first requests missed the cache and subsequently read their files from R2. Ten concurrent warm downloads returned byte-identical PDFs, with a slowest client round trip of 3,173 ms. PDF inspection verified the line order, totals and page numbering. The R2 dashboard showed both cache prefixes, disabled public access and the enabled 180-day rule scoped to `pdf-cache/`. Its object details did not show a specific expiration timestamp. The probe hostname was detached and its token revoked. [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) · [Durable Object limits](https://developers.cloudflare.com/durable-objects/platform/limits/)

A private scheduled probe then found zero cache entries for five fresh synthetic invoices. It sent ten concurrent renderer calls, including six for the same 60-line invoice. All ten succeeded in 2,488 ms. R2 held one PDF per invoice, and the entire check took 3,457 ms. D1 showed zero email operations and zero portal grants for the batch. The temporary schedule was removed. Peak memory remains unmeasured.

The Royal Glow account has Zero Trust Free and uses the team domain `theroyalglow.cloudflareaccess.com`. To recreate the Google connection, use an External OAuth web client with `https://theroyalglow.cloudflareaccess.com` as the authorized JavaScript origin and `https://theroyalglow.cloudflareaccess.com/cdn-cgi/access/callback` as the authorized redirect URI. Enter the client ID and secret directly in Cloudflare One under **Integrations → Identity providers → Google**, then test the connection. The Google client ID is separate from the Access application audience used by Wrangler. [Cloudflare Google identity provider setup](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/google/)

1. Run the [standalone rendering probe](../../scripts/probes/invoice-worker/README.md) in the Royal Glow Cloudflare account and record the hosted Free-plan measurements. Use the existing `rgss-invoice-staging` D1 database and keep the staging R2 bucket private.
2. Verify the Cloudflare Access application for `invoice-staging.theroyalglow.in` before attaching the Worker domain. Use Google as its only login method and admit the exact designated developer Gmail for bootstrap. Configure the billing service token for `/internal/v1/invoice-events` and its exact `/reconcile`, `/recover`, `/archive-original`, `/source-coverage`, `/checkout-collections`, and `/branch-settlement` subpaths. Use a separate token for `/internal/v1/staff-roster`. Check the hostname for existing DNS or Worker bindings first. [Workers custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) · [Google identity provider](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/google/).
3. In `apps/invoice`, use the Royal Glow deployment identity. For the named Wrangler profile, set `CLOUDFLARE_AUTH_PROFILE=rgss-invoice-staging` in the deployment shell, then verify the account with `bun run wrangler whoami`. Set `INVOICE_STAGING_ACCOUNT_ID`, `INVOICE_STAGING_D1_ID`, `INVOICE_STAGING_ACCESS_TEAM`, `INVOICE_STAGING_ACCESS_AUDIENCE`, and `INVOICE_STAGING_DEVELOPER_EMAIL`, then run `bun run --filter @rgss/invoice configure:staging`. It uses Wrangler to verify the D1 ID and name in the Royal Glow account. Continue only after the command confirms it wrote the ignored `wrangler.staging.local.json`. That config binds the dedicated resources with email, policy sync, `workers.dev`, and previews disabled.
4. In `apps/invoice`, inspect the generated bindings with `bun run wrangler deploy --dry-run --config wrangler.staging.local.json`. After reviewing and committing the numbered migrations, use the freshly verified config for `bun run wrangler d1 migrations list DB --remote --config wrangler.staging.local.json` and `bun run wrangler d1 migrations apply DB --remote --config wrangler.staging.local.json`. Wrangler can initialize its D1 migration tracking table when listing migrations for the first time. Deploy using `bun run wrangler deploy --config wrangler.staging.local.json`. Attach distinct staging Worker secrets `BILLING_EVENT_SECRET` and `INVOICE_ROSTER_SECRET` with at least 32 random characters each. Keep them in the Worker secrets store and give the matching rehearsal publishers their values through their stage secrets.
5. Set both `REHEARSAL_INVOICE_EVENTS_ORIGIN` and `REHEARSAL_INVOICE_ROSTER_ORIGIN` to the staging Worker origin. Bootstrap the developer, branches and initial owners through the roster and access flows below. With synthetic data, verify Google sign-in, owner and accountant download, cross-branch denial, revocation, signed checkout ingestion, and an identical signed replay. Measure gateway and render CPU, memory, startup, and concurrency. A successful local build establishes bundle compatibility. The hosted measurements establish Free-plan fit.

### Run the hosted staging smoke check

After deploying the staging Worker with email paused, supply `INVOICE_STAGING_BILLING_EVENT_SECRET` and the staging billing service token through `INVOICE_STAGING_BILLING_ACCESS_CLIENT_ID` and `INVOICE_STAGING_BILLING_ACCESS_CLIENT_SECRET`. Run `bun run --filter @rgss/invoice smoke:staging` from the repository root.

The check fixes the target to `invoice-staging.theroyalglow.in`, checks anonymous portal and PDF access, and uses signed reconciliation to confirm the reserved synthetic branch before writing. It sends one synthetic invoice without a recipient or delivery instruction, verifies signature rejection and exact replay, and checks the resulting invoice ID and paise total. Repeat runs reuse the same fixture. The synthetic branch stays outside the staff roster. Complete the signed-in role, private PDF rendering, and hosted resource measurements separately.

On 2026-11-28, the isolated `rgss-invoice-rehearsal` Neon project applied all 46 reviewed migrations. The Admin checkout code ran locally against that managed database and recorded a synthetic ₹500 service checkout with ₹173.33 UPI and ₹326.67 cash. The Admin outbox job deliberately dropped the first acknowledgement after Cloudflare staging accepted the event with HTTP 201. It replayed the same bytes, received HTTP 204, and marked the event published on the second attempt. Neon held one invoice and two allocations totaling 50,000 paise. Signed reconciliation and D1 confirmed one matching invoice, zero email operations, and zero portal grants on the synthetic branch. The local Worker rehearsal rendered both payment amounts and reproduced the same PDF bytes after cache eviction. The deployed AWS Admin job and QStash scheduling still need rehearsal.

### Prepare production Worker configuration

Verify the production Google-only Access application for `invoice.theroyalglow.in`, the private `rgss-invoices` bucket, the `rgss-invoice-production` D1 database, and the hostname's routing in the Royal Glow account. Use the production application's Access audience and exact bootstrap Gmail. Set `INVOICE_PRODUCTION_ACCOUNT_ID`, `INVOICE_PRODUCTION_D1_ID`, `INVOICE_PRODUCTION_ACCESS_TEAM`, `INVOICE_PRODUCTION_ACCESS_AUDIENCE`, and `INVOICE_PRODUCTION_DEVELOPER_EMAIL`.

Run `bun run --filter @rgss/invoice configure:production` with a Royal Glow Wrangler profile that can read D1 metadata. It verifies the D1 name and ID and writes the ignored `apps/invoice/wrangler.production.local.json`. The generated config disables email, Access policy sync, previews, and `workers.dev`. It uses the billing source `production`. Use that same source for the production Admin invoice and staff roster publishers when they are ready.

For the production AWS Admin deploy, set `INVOICE_EVENTS_URL=https://invoice.theroyalglow.in/internal/v1/invoice-events` and `INVOICE_EVENTS_SOURCE=production` together. Set `INVOICE_ROSTER_URL=https://invoice.theroyalglow.in/internal/v1/staff-roster` and `INVOICE_ROSTER_SOURCE=production` together. Leave both settings for each publisher unset until that route is ready. SST rejects a partial pair or a different target before creating resources.

From `apps/invoice`, inspect the bindings with `bun run wrangler deploy --dry-run --config wrangler.production.local.json`. Use stage-specific Worker secrets and service credentials. Follow the [launch checks](../../design/invoicing-modernization-plan.md#launch-checks-for-each-increment) before applying migrations or attaching the hostname.

### Production go-live, in order

Each step needs the maintainer's accounts or approval; stop at the first that fails.

1. **Wrangler identity.** In `apps/invoice`: `$env:CLOUDFLARE_AUTH_PROFILE='rgss-invoice-staging'; bun run wrangler login`, sign in with the Royal Glow Cloudflare account, and confirm `bun run wrangler whoami` lists that account (ID starting `6493306f`). A different account listed means stop.
2. **Staging D1.** `bun run wrangler d1 migrations list DB --remote --config wrangler.staging.local.json`, then `… apply …` for `0031` to `0039`. Deploy the staging Worker and run `smoke:staging` and `smoke:staging-renderer` (above).
3. **Neon.** Resolve the `0046` number clash with the state-machines branch first (whichever merges second regenerates its unapplied migrations, then `bun run drift:reference`). Apply `0046` to `0053` through `migrate.yml`: dev, test, pprd, then prod.
4. **Production D1 and Worker.** Back up first (`wrangler d1 export` or D1 Time Travel's bookmark), apply `0031` to `0039` with `wrangler.production.local.json`, deploy, and set the production secrets: `BILLING_EVENT_SECRET`, `INVOICE_ROSTER_SECRET`, `INVOICE_PDF_HMAC_SECRET`, `INVOICE_COMMANDS_SECRET`, `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET`, and the Access service tokens (`ACCESS_POLICY_TOKEN` only once policy sync is staged).
5. **Admin.** Set `INVOICING_SERVICE_URL=https://invoice.theroyalglow.in` (issue #199), the `INVOICE_EVENTS_*` and `INVOICE_ROSTER_*` pairs and the matching secrets in the production SST stage, then deploy Admin. Admin's credit-note handling needs the new Worker, so the Worker goes first.
6. **Issuer details.** In Admin → Branches (Developer), Rayasandra's GSTIN is `29CHCPR8550F1ZZ` (Karnataka, from the maintainer); enter it with the legal name exactly as on the GST registration certificate. Every other branch keeps no GSTIN until it has its own registration: it can't issue live invoices (TX-08), which is the intended block. Staging uses synthetic GSTINs only.
7. **Tax review.** The CA confirms the rate and SAC codes per branch; the Developer marks the versions reviewed on Settings → Tax, then switches on live invoicing in Settings. Until then invoices say they are test invoices and aren't emailed.
8. **People.** Add the CA in Admin → Users & Roles → Invoice portal before the first v2 roster runs (it replaces D1 grants), then confirm the roster job delivered.
9. **Switch one branch.** Admin → Users & Roles → Invoice portal → **Send from the invoice portal** for Rayasandra. Issue one real invoice: check its PDF, its email, the GST review, the books and the month's journal download.
10. **Backups.** Configure and enable the nightly backup (below), run it once by hand and confirm both restore checks pass.

### Serve signed Admin PDF requests on the Worker

The Worker implements the private render and download contract used by Admin. Configure a separate Cloudflare Access application with a Service Auth policy for the exact `/v1/invoices` and `/v1/invoices/download` paths on each environment's invoice hostname. Give it a dedicated renderer service token. The portal's Google policy and the billing and roster tokens have separate access rules. [Access application paths](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/) · [Service tokens](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/)

Access rules inherit to child paths. Use a hostname-specific WAF Block rule to reject descendants outside the download endpoint. For staging, the expression is `(http.host eq "invoice-staging.theroyalglow.in" and starts_with(http.request.uri.path, "/v1/invoices/") and http.request.uri.path ne "/v1/invoices/download")`. Use the production hostname on its own rule. [WAF custom rules](https://developers.cloudflare.com/waf/custom-rules/)

Generate a stage-specific signing secret of at least 32 random characters. Set it as `INVOICE_PDF_HMAC_SECRET` in the Worker and `InvoicePdfHmacSecret` in Admin's SST stage. Set `InvoicePdfAccessClientId` and `InvoicePdfAccessClientSecret` in that stage. Rehearsal secret names use the `Rehearsal` prefix. Configure `REHEARSAL_INVOICING_ORIGIN` for `https://invoice-staging.theroyalglow.in` during rehearsal. At cutover, set the production Actions variable `INVOICING_SERVICE_URL` to `https://invoice.theroyalglow.in` for the approved AWS deploy.

Set `INVOICE_STAGING_PDF_RENDER_FROM` or `INVOICE_PRODUCTION_PDF_RENDER_FROM` to the corresponding UTC cutover instant when generating that environment's Wrangler config. Fresh rendering requires a configured cutoff and saved issue facts for an invoice issued at or after it. Signed downloads and render replays can retrieve existing private PDFs from `invoices/` without creating a new document. Use download-only requests when checking for historical originals. Keep the `invoices/` prefix outside the 180-day `pdf-cache/` rule.

Before switching Admin, verify in staging that Access rejects a missing or wrong token and the Worker rejects an invalid HMAC with the valid token. Render a fresh synthetic split-payment invoice, replay it, and download it through the signed routes. Verify the exact object key, identical PDF bytes, intact invoice values, and a successful cold request within Admin's 10-second timeout. Confirm pre-cutoff misses create no objects. Keep customer email paused during this rehearsal.

Run `bun run --filter @rgss/invoice smoke:staging-renderer` with the deployed `INVOICE_STAGING_PDF_RENDER_FROM` cutoff and the staging values for `INVOICE_STAGING_PDF_HMAC_SECRET`, `INVOICE_STAGING_PDF_ACCESS_CLIENT_ID`, and `INVOICE_STAGING_PDF_ACCESS_CLIENT_SECRET` supplied through the process environment. The command uses only `invoice-staging.theroyalglow.in` and verifies that the renderer token is denied on portal, billing, roster and unlisted renderer paths before rendering. A successful run stores one private synthetic PDF under `invoices/` and reports its key, size and timings. It creates no invoice or delivery records.

Drain or reconcile outstanding pre-cutover PDF jobs before changing Admin's renderer origin. When Admin owns email delivery and uses the Worker, a missing attachment fails the job before contacting the email provider. Check the QStash dead-letter queue for persistent failures, including pre-cutoff invoices with missing originals. Verify an attachment through the approved test delivery flow before enabling sending. Roll back to a separately verified signed Node origin that can read the same private invoice keys. [QStash dead-letter queue](https://upstash.com/docs/qstash/features/dlq) · [Portable Node renderer](NODE-RENDERER.md)

### Branch access administration

The admin portal is the only place access is managed ([design](../../.kiro/specs/invoice-portal-admin-control/design.md)). In Admin, **Users & Roles** sets each branch's Owner and Manager, and its **Invoice portal** panel lets the branch's Owner or the Developer add and remove chartered accountants by the Google address they sign in with. Any Google account works, including a CA firm's Google Workspace address. Admin publishes the complete list as a signed [staff roster](#staff-roster-sync) after every change and every 15 minutes, and the portal applies it whole.

| Role | Comes from | In the portal |
| --- | --- | --- |
| Owner | The branch's Owner in Admin | Everything for the branch, including approvals |
| Manager | The branch's Manager in Admin | Invoices and daily finance work, without approvals |
| Chartered accountant | Users & Roles → Invoice portal | Read and export only |
| Developer | Admin's Developer (katbose.dev@gmail.com) | Owner-level access at every branch |

`/portal/access` shows who has access to each branch, the time of the last roster and the Google allowlist status. Its only setting is whether an accountant may see a branch's settlement amounts, which the branch's Owner or the Developer decides. Every grant the roster adds, changes or removes is recorded with `admin portal` as the actor.

1. Apply D1 migrations through `0031_admin_managed_access.sql`. The first version-2 roster replaces every grant, so accountants typed into an earlier portal version must be added again in Admin.
2. Set `ACCESS_DEVELOPER_EMAIL=katbose.dev@gmail.com`. This address stays on the Access allowlist so the Developer can open `/portal/access` before the first roster arrives. All invoice access comes from the roster; the access page warns when this address differs from Admin's Developer.
3. Create a reusable Allow policy named `rgss-invoice-staging-portal` used only by this staging app. Include exact email rules and require the staging Google login method. Seed the developer in the policy and confirm a successful sign-in before turning on sync. The Worker owns the policy's email membership while sync is enabled.
4. Set `ACCESS_ACCOUNT_ID`, `ACCESS_POLICY_ID`, and `ACCESS_GOOGLE_IDP_ID`. Store `ACCESS_POLICY_TOKEN` as a Worker secret scoped to administration of this individual policy. Set `ACCESS_POLICY_SYNC_ENABLED=true` after checking the staging roster against the existing policy membership. Every five minutes a single Durable Object compares the addresses with current grants plus the bootstrap developer with the policy. It preserves the other policy controls and skips writes when the lists match. [Cloudflare policy update API](https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/subresources/policies/methods/update/).
5. Remove an accountant in Admin during their signed-in session and verify that the branch disappears from their portal within a minute, followed by removal from the edge policy on a successful sync. During a Cloudflare API outage the Worker keeps enforcing the current D1 grants.

### Staff roster sync

1. Apply D1 migrations `0005_staff_roster.sql` and `0031_admin_managed_access.sql`. Create a Cloudflare Access Service Auth policy scoped to `/internal/v1/staff-roster`. Give Admin the corresponding service token and set the same random `INVOICE_ROSTER_SECRET` of at least 32 characters in Admin and the Worker. Use a distinct secret from `BILLING_EVENT_SECRET`.
2. Configure the [Admin publisher](../admin/README.md#background-jobs-and-integrations) using the full HTTPS `INVOICE_ROSTER_URL` and an `INVOICE_ROSTER_SOURCE` matching the Worker's `BILLING_SOURCE` (initially `staging`). SST loads `InvoiceRosterSecret`, `InvoiceRosterAccessClientId`, and `InvoiceRosterAccessClientSecret` for Admin when the URL and source are set. For an isolated SST rehearsal set `REHEARSAL_INVOICE_ROSTER_ORIGIN` to the dedicated Worker origin and provision the corresponding `Rehearsal` stage secrets. The rehearsal uses source `staging`.
3. Verify a signed job run with synthetic staff before enabling the optional QStash schedule. From `apps/admin`, preview with `bun run register-schedules --dry --jobs invoice-staff-roster`. Register the same scoped job after verifying capacity for one schedule and 96 runs per day. A registration without `--jobs` skips this schedule.

The roster (version 2, `packages/types/src/invoice-roster.ts`) lists every branch with its name, each branch's Owner, Manager and chartered accountants (at most 10 per branch), and the Developer. Owners, Managers and the Developer count only with a verified email, a linked Google account and no ban. A person holds one role per branch; the higher role wins. Admin queues an immediate publish when a branch's Owner or Manager changes and when an accountant is added or removed; the 15-minute schedule repairs a missed one. The Worker accepts a newer signed snapshot, ignores superseded revisions, rejects different content at the same revision and refuses version 1. Each import replaces the grants and audits the changes in one D1 transaction. Deploy the Worker before the Admin release that publishes version 2: between the two, roster runs fail and the previous grants stay in force.

### Checkout snapshots

The release candidate includes the reviewed `0045_invoice_outbox_and_checkout_payments.sql` migration, snapshot, journal, and fingerprint from commit `546a7ea`. It follows the upstream booking and push subscription migrations 0043 and 0044. Use this migration chain for rollout. The older feature worktree's draft migrations reused upstream numbers.

Service checkout, membership purchase, and membership session issuance each write one pending row in `invoice_issue_outbox` within the transaction that issues the invoice. The JSON captures the assigned number, issue time, branch and booking, seller and buyer details, line-level tax and payment facts, and the intended Takumi template version. The invoice ID also identifies its issue event.

### PDF templates

`takumi-v2` is the [pdfcn Invoice Classic adaptation](src/template/PDFCN-LICENSE.md) for newly issued snapshots. It renders the saved invoice number, issue date, parties, line-level SAC and tax facts, payment method, and totals. The `takumi-v1` layout remains available for older snapshots. The renderer uses the version in the immutable snapshot. The PDF cache key includes that snapshot's hash, so rendering a new invoice version requires no cache migration.

Deploy a Worker that supports both versions before deploying Admin and checkout code that issues `takumi-v2`. Retain a Worker version that can render both as the rollback target once any `takumi-v2` event has arrived. Pre-release staging PDFs rendered by the old boxed-HTML path may contain literal markup. Rehearse with new synthetic IDs or remove only the affected synthetic staging cache objects before verifying regeneration.

### Publish checkout snapshots

1. Configure a Cloudflare Access Service Auth policy scoped to `/internal/v1/invoice-events`. Set Admin's `INVOICE_EVENTS_URL` to that full HTTPS endpoint and `INVOICE_EVENTS_SOURCE` to the Worker's `BILLING_SOURCE`. Give Admin the service token via `INVOICE_EVENTS_ACCESS_CLIENT_ID` and `INVOICE_EVENTS_ACCESS_CLIENT_SECRET`. Set `INVOICE_EVENTS_SECRET` to the Worker's `BILLING_EVENT_SECRET`.
2. In SST, these three credentials use the stage secrets `InvoiceEventsAccessClientId`, `InvoiceEventsAccessClientSecret`, and `InvoiceEventsSecret`. For an isolated rehearsal use `REHEARSAL_INVOICE_EVENTS_ORIGIN` and the corresponding `Rehearsal` stage secrets. The rehearsal publishes source `staging`. Keep each environment pointed to one matching Worker and D1 register.
3. Verify synthetic events using the signed Admin job at `/api/jobs/invoice-outbox`. Compare invoice identifiers and paise totals between Neon and the portal and confirm the Worker creates no email intent from this job. Preview the opt-in 15-minute schedule from `apps/admin` with `bun run register-schedules --dry --jobs invoice-outbox`. Enable it after the staging check and confirming capacity for one schedule and 96 runs per day.

Each sweep claims up to eight due records. Admin saves the exact event body before sending it and reuses those bytes after failed or lost responses. Only a Worker `201` or `204` marks the record published. A transient failure leaves the invoice eligible for retry after five minutes, and an expired lease can be reclaimed. Input that fails local validation or conflicts with a stored Worker invoice is marked failed for review. Inspect the outbox state and reconcile the invoice ID and pinned body before taking action on a failed row.

By default new issued invoices are imported without a delivery intent while the existing Admin invoice job emails customers. Historical records require a separately reviewed backfill. Handing a branch's invoice emails to the portal is a per-branch switch in Admin, described [below](#hand-a-branchs-invoice-emails-to-the-portal).

### Reconcile a closed invoice month

Apply D1 migration `0006_invoice_reconciliation_index.sql` and deploy the Worker summary route at `/internal/v1/invoice-events/reconcile`. Give the Admin billing service token access to that exact path as well as the issue event path. The two requests use the same environment-specific billing secret and distinct signed payload types.

From an authenticated Admin developer session, open `/api/invoice-reconciliation?month=YYYY-MM`. The default is the previous month in India Standard Time. This read-only JSON report compares stored invoice counts and integer-paise amounts by issuing branch. Neon counts uncaptured historical invoices separately and uses their recorded creation time when the original issue time is missing. The report identifies published, pending, failed, and uncaptured counts. Delta is the portal figure minus the Neon figure.

A month is `matched` when the totals agree and all source invoices are marked published. Equal totals with incomplete publication coverage report `incomplete`. Any branch delta reports `different`. An empty period reports `empty`. The report reads Neon and D1 independently. Compare again after the queue has drained if publishing was in progress. This aggregate check can establish count and amount agreement. Per-invoice identity, R2 integrity, GST, collections, and approved historical backfill have separate checks.

For an exact check, open `/api/invoice-reconciliation?month=YYYY-MM&branchId=<branch-id>` from the same authenticated Admin developer session. The Worker returns invoice IDs and integer paise from that branch's closed IST month over the same signed service route. Admin compares these against Neon and lists missing IDs on either side, amount differences, and incomplete publication. Use both checks before promoting a shadow import. The branch check supports up to 2,000 invoices per side. It reads the two indexes and leaves uploads and delivery queues untouched.

#### Recover one previously published invoice

Apply D1 migration `0027_invoice_recovery.sql` before deploying the matching Worker and Admin. Give the billing service token access to `POST /internal/v1/invoice-events/recover`. From the Admin developer session, send a same-origin JSON `POST /api/invoice-reconciliation` for the invoice and branch identified during reconciliation.

```json
{"report":"recover_invoice","branchId":"branch-1","invoiceId":"invoice-42","reason":"Missing from the branch register"}
```

Admin uses the exact event bytes previously acknowledged by the Worker and records the recovery request in the audit log. The Worker can restore a missing invoice index, snapshot or report facts without allocating a new invoice number or creating any emails. A conflict with saved records requires review. Automatic invoices with missing delivery history stay unavailable for resend until the original initial-send record is restored and reconciled. Review restored delivery records before starting queue processing after an outage. Keep email paused if rolling back to an earlier Worker while any automatic delivery histories remain incomplete. Records without an acknowledged event still require a separate historical backfill.

#### Inventory historical records for backfill

After applying the reviewed Neon outbox migrations, open `/api/invoice-reconciliation?report=backfill_inventory&month=YYYY-MM&branchId=<branch-id>` from an authenticated Admin developer session. The source-only report reads up to 2,000 invoices for one closed IST branch month and works before the Worker is configured. It shows saved invoice IDs, numbers and amounts, distinguishes the saved tax point from the creation-time fallback, and indicates whether a prior event or PDF reference exists.

In Admin, **Integrations → Invoice recovery** provides the same inventory. Select a branch and a closed month to load it. Choose **Compare with portal** to see individual differences and amounts for that branch and month. The inventory remains available if the portal connection is unavailable. Review a saved event or stored original before confirming the individual action with a reason.

Verify the pinned event before using the recovery endpoint. Review pending or failed events through the existing outbox process. For uncaptured invoices, locate the archived original and confirm it against the billing record before planning an import. A recorded reference indicates where to look; private originals can exist without one. The inventory skips customer details and raw PDF URLs.

#### Archive a historical original PDF

Apply D1 migration `0028_original_invoice_archive.sql`, deploy the matching Worker and Admin, and allow the billing service token to call `POST /internal/v1/invoice-events/archive-original`. From an authenticated Admin developer session, send a same-origin JSON `POST /api/invoice-reconciliation` for an uncaptured invoice selected during backfill review.

```json
{"report":"archive_original","branchId":"branch-1","invoiceId":"invoice-42","reason":"Verified historical record"}
```

Admin requests the existing PDF from the configured legacy renderer's signed download route. It uses the stored number and date to resolve the renderer's object key and rejects collisions in the normalized key for that UTC year. The renderer reads its existing storage. Admin and the Worker require the PDF header and end-of-file trailer and enforce a 1 MiB limit. The Worker keeps an integrity-checked copy under `original-archive/` in private R2. The Admin audit records the selected invoice, branch and reason. Replaying the same request verifies the copy and can repair a missing object.

In staging, a real synthetic PDF from the Node renderer returned HTTP 201 on archive and 204 on exact replay. The Worker rejected the same invoice with changed facts, and rejected an unregistered branch or an issued invoice ID. D1 recorded one matching archive, zero issued invoices and zero email operations. Cloudflare Access denied the anonymous download.

The local historical rehearsal seeded invoices before the tax snapshot guards and applied all 46 PostgreSQL migrations. It verified branch and outbox exclusion, rejection of normalized key collisions within a UTC year, and the IST month boundary. A separate transport check used the Admin archive code, signed Node download, local S3 fixture and Worker. The first request archived the same PDF bytes, replay verified the copy, and both requests left invoice counts and email operations at zero. Production records still need source and original evidence review before import.

Staff and CA users with the current branch grant can find the archived original in **Find an invoice** using its booking ID, booking number or invoice number. A creation-time fallback appears as a billing record date. The archive stays separate from invoice and GST registers, payment and refund views, and email delivery. A captured invoice's normal search result takes precedence if the portal later receives its exact source snapshot.

#### Publish a billing source check

Apply D1 migration `0013_invoice_source_coverage.sql` and deploy the matching Worker before enabling this action in Admin. Extend the billing service token's Access policy to allow `POST /internal/v1/invoice-events/source-coverage`. The Worker verifies the raw HMAC and expected environment on that route.

In Admin, open **Integrations → Publish invoice reports**. Choose a branch, a closed IST month, and **Billing source coverage**, then publish. Admin reads Neon once and signs the state counts, total paise, and SHA-256 of the ordered invoice ID and amount pairs. It sends the digest and counts without customer details. The Worker uses the latest observation and keeps the saved drafts intact. Publish a new check after a replay or late issue to review current billing coverage. The Admin audit log records successful updates with the actor, report, branch, month, and observation time.

### Review recorded service collections

New positive paid service checkouts record a receipt and invoice allocation for each payment method in the same Neon transaction that issues the invoice. Admin can split the exact total across two distinct methods chosen from cash, UPI and card. Both amounts must be positive integer paise. The issued snapshot keeps both methods and amounts for the PDFs. The invoice register CSV uses `split` in its existing payment method column. Zero-value checkouts create no receipt. Earlier invoices keep their existing records.

Apply the reviewed Neon migration `0045_invoice_outbox_and_checkout_payments.sql` and D1 migrations `0015_checkout_collections.sql` and `0016_invoice_split_payment.sql` before rolling out the corresponding services. Verify split-payment support on the portal Worker and the signed renderer Admin will use before deploying the Admin version that records split payments. Retain compatible renderer versions after the first split checkout. Rehearse one cash and UPI checkout with synthetic data. Confirm the two receipts and allocations sum to one issued invoice, the PDF lists both amounts, the register marks it `split`, and a signed replay leaves the invoice and allocations intact.

Use `defer_production_deploy` when promoting this release to `prod`. Checkout writes to the new Neon tables even while the publisher is disabled. Apply the reviewed migration and verify the configured signed renderer and portal before dispatching the AWS workflow for the promoted commit. [Production promotion guide](../../knowledge-base/branch-promotions.md)

Grant the billing service token access to `POST /internal/v1/invoice-events/checkout-collections`. From **Integrations → Publish invoice reports** in Admin, select the branch, IST month, and **Recorded service collections**. Current-month snapshots include receipts recorded before the observation cutoff. The report carries only receipt dates in IST, tender labels, counts, and amounts in paise. It leaves individual account and payment details in Neon.

Open **Recorded service collections** on the dashboard and select an assigned branch and receipt month. The report distinguishes unpublished data from a published snapshot with zero recorded receipts. A split checkout contributes one receipt and its amount to each payment method. Review historical receipts, membership payments, refunds, and bank payouts through their own records.

### Prepare a daily cash close draft

Apply D1 migration `0017_cash_close_drafts.sql` before deploying the matching Worker. Open **Daily cash close** and select one branch and one completed IST business date. Publish a collections snapshot for that month using the reconciliation action above. The snapshot must have been read after the selected IST date. A published snapshot can show zero recorded cash for older days with incomplete ledger coverage. A newer snapshot may change the total for an earlier day.

An owner or manager enters opening cash, other cash receipts, refunds, payouts, bank deposits out of the drawer, and the physical amount counted. Enter verified receipts missing from the ledger under other cash received. The draft adds signed service cash receipts to the opening float and other cash, then subtracts the recorded outflows. A variance is counted cash minus expected cash. A reason is required for a variance or a subsequent revision. Each saved draft retains its source read time, amounts, and author. Accountants can view their assigned branch drafts.

Apply `0018_cash_close_approvals.sql` with the matching Worker. A branch owner can approve the latest revision after reviewing its cash figures and the recorded reason for any variance. An approval note is required when the cash differs from the expected amount. If a new collections snapshot changes the day's service cash, save and review a new draft before approving. A new revision needs its own approval. Previous approvals stay visible with their original drafts, approvers, notes, and times.

Apply `0019_cash_deposit_evidence.sql` and `0020_cash_deposit_corrections.sql` with the matching Worker. For an approved close with a cash deposit, the owner can use **Link bank credit** to enter the statement's credit date, transaction reference, and credited amount. The single credit must equal the full deposit on the approved revision. Each reference can have one active link per environment, even across branches. If a later approved revision changes the deposit total, the page flags the difference and keeps the saved link.

A branch owner can void a mistaken link with a reason. The original reference, amount, revision, and recorder remain visible with the correction reason, owner, and time. Voiding releases the reference. An owner can record a replacement against an eligible approved close. Retrying the voided link's original submission keeps it voided.

Include `invoice_cash_close_draft`, `invoice_cash_close_approval`, and `invoice_cash_deposit_evidence` together in D1 backup and restore rehearsals. This workflow records a manually verified statement entry. Partial or combined deposits remain open.

Refunds paid back in cash from the portal belong in the day's count (D1 migration `0037_cash_refunds_and_bank_matches.sql`). The page shows the day's cash refunds and fills them in under cash refunds. A count can name more than the portal recorded, for a refund paid back before the portal had a request for it, but never less: the save and the approval both refuse a count below the day's portal cash refunds. A refund paid back in cash on a day whose latest count is already approved must already be inside that count; otherwise count the day again first, and the refund form says so. Bank refunds don't touch the drawer.

### Review daily cash closes by month

Open **Monthly cash close review** on the dashboard and choose one assigned branch and an IST month. The review includes completed dates where the service ledger recorded cash or staff saved a cash-close draft. A date with recorded cash and no draft needs a close. A draft without a usable collections snapshot shows that its source is unavailable. Days with neither record stay outside the list.

The report links each date to its daily close. It shows the latest draft's approval, cash shortage or overage, changes to recorded service cash, and the active bank credit against the saved deposit. An earlier approval or bank link remains in the daily history. The review is live and branch-scoped.

Apply D1 migration `0021_cash_close_month_exports.sql` to enable **Download cash-close CSV**. It exports the selected branch and month with one row per date shown. Amounts are integer paise, with blanks for unavailable figures. The file includes expected cash, counted cash, variance, source and approval status, and the amount and revision of an active bank credit. Customer details, staff addresses, bank references, and notes stay out of the download.

The Worker records the download's actor, scope, source observation, schema version, row count, and CSV checksum in `invoice_cash_close_month_export`. The response's `X-Invoice-Report-Id` identifies the audit record. Include this table in D1 backups alongside the cash close and deposit history.

### Import bank and provider statements

In **Bank and provider statements**, select one branch and use a consistent account or provider label. Owners and managers can preview and confirm an import. The CA can review imported rows for assigned branches. Use a UTF-8 CSV with this header and up to 100 transactions or 32 KiB per file.

```csv
branch_id,posted_on,reference,direction,amount_paise
branch-1,2025-12-15,DEPOSIT-101,credit,250000
```

Use the assigned branch ID on every row, a posted date, the bank or provider reference, `credit` or `debit`, and positive whole paise. Omit account numbers from the label. Keep each file to one account and one branch. Migration `0023_statement_imports.sql` stores the normalized rows and import receipt. Reimporting the same rows for the same account reopens the previous receipt. Conflicting references reject the entire import.

Each imported line can be matched to the record it shows (D1 migration `0037`): a credit to a cash deposit linked in cash close, a debit to a supplier payment made by UPI, card or bank transfer, or to a refund paid back by bank. A line lists the active records of its branch with its direction and amount, dated on or before it, up to five; the deposit with the line's own reference, date and amount comes first, marked **Suggested**. Owners and Managers match and unmatch; the CA sees the matches. A match is a record someone confirms, never a guess the page makes. Unmatching needs a reason, and every match and unmatch stays in the history. While a line is matched, the deposit or payment it names can't be voided: the cash-close and supplier-bill pages show the match instead of the void form. A closed month refuses both matching and unmatching its lines until it is reopened.

Staff verify the receiving account before matching. Native bank mappings, settlement fees, combined payouts and individual electronic receipts need account-specific fixtures.

### Keep the books

Apply D1 migration `0038_books.sql`. **Books** on the dashboard shows one branch's IST month: the profit and loss, the trial balance of the month's entries, and the journal. The journal is derived from the documents when the page is read, so there is no second copy to drift (finance-platform FD-6):

| Document | Debit | Credit |
| --- | --- | --- |
| Invoice (reviewed tax rates) | Cash in drawer or Bank, per tender | Service or Membership revenue (taxable value), Output CGST, Output SGST |
| Credit note | Sales returns, Output CGST, Output SGST | Refunds payable |
| Refund paid back | Refunds payable | Cash in drawer or Bank |
| Approved cash count with a variance | Cash in drawer (over) or Cash over and short (short) | the other one |
| Cash deposit credited | Bank | Cash in drawer |
| Supplier bill | the category's expense (net of GST), Input GST | Supplier payables |
| Supplier payment | Supplier payables | Cash in drawer or Bank |

A split payment is booked per tender: Admin's checkout sends both tenders, and D1 `0039` keeps them in `invoice_payment_tender` at ingest; an invoice ingested before `0039` is indexed from its record the first time the books read it. A difference of a paisa between the tenders and the tax facts goes to Rounding differences. Test invoices and credit notes (tax rates not reviewed) stay out, like they stay out of GST, and the page counts them. So does it count invoices without saved tax facts and cash days whose latest count waits for approval.

Apply D1 migration `0039_books_balances_and_exports.sql` for balances and the downloads below. The **trial balance** shows each account's balance brought forward, the month's debits and credits, and the balance carried forward. D1 sums every document before the month, so the page never re-derives years of documents; the sums follow the same posting rules as the journal (`aggregateDocuments` in `src/books-ledger.ts` is the reference the tests hold them to). The **balance sheet** at the month's end lists assets, liabilities and owner's capital, with the financial year's profit (from 1 April) apart from the profit brought forward from earlier years. No year-end entry closes the year's profit to capital: the CA does that.

The branch Owner (and the Developer) can post a manual entry for what no document records: salaries, rent paid outside the portal, and opening balances on the first day (for example cash and bank against owner's capital). Each line is a debit or a credit; the debits must equal the credits. Revenue and sales returns come only from tax documents and can't take a manual line. Output CGST and SGST take only debits, for GST paid to the government (Dr Output CGST, Dr Output SGST, Cr Bank); only a reversal credits them back. An entry is never edited or deleted: **Reverse this entry** posts its mirror image, once, dated on or after it, in an open month. Managers and the CA read the books.

**Download the month's journal (CSV)** gives one row per line of every entry, derived and manual: entry number, date, kind, reference, memo, account code and name, debit and credit in paise. The CA imports it into their accounting software. Each download is recorded in `invoice_report_export` (`journal_csv`) with the SHA-256 of the file served.

Input GST is the GST on supplier bills. Where the branch's rates give no input tax credit, the CA decides whether to move it to expenses with a manual entry. Books by GSTIN across branches are a later slice.

### Review refund requests

Use **Refund review** on a booking or invoice search result. Owners and managers can select the original tender and affected service lines on a verified paid service invoice, enter an amount and record the reason. Pending and approved requests reserve an amount against the saved tender. A rejected request releases that reservation. The branch owner can record one approval or rejection with a note. Accountants can read request history for their assigned branches.

Apply `0025_refund_requests.sql` and `0033_refund_credit_notes.sql`. The portal's tender limit is based on the amount paid at issuance.

A refund ends in a credit note (CGST Act s.34), never an edited invoice (finance-platform design SM-3 to SM-5):

1. **Request**: a Manager or Owner asks; the requester or the Owner can withdraw it before a decision. Withdrawn, rejected and refused requests release their amount.
2. **Decision**: the branch Owner approves with the credit-note reason (service found deficient, or charged more than due) or rejects, with a note.
3. **Credit note**: approval asks Admin (`POST /api/invoice-portal/credit-notes`), which issues it in Neon in the branch's own series (`RS/CN2627/0001`) and answers with the document. The request body is pinned at approval and signed with `INVOICE_COMMANDS_SECRET`; a lost answer is asked again and Admin returns the same credit note. Admin unreachable or busy: retried with backoff for a day (the five-minute sweep), then **failed** until the Owner asks again. Admin refusing (e.g. more than the lines have left): **credit note refused**, with Admin's reason. In the same Neon transaction, a credit note on a service invoice takes back the customer's unspent gems that the invoice no longer earns (gems already spent stay spent), and one on a membership purchase gives back the minutes its money bought; if those minutes are used or booked, Admin refuses it (`minutes_in_use`) and nothing is issued.
4. **Payout**: a Manager or Owner records how the money went back (cash, or UPI/card/online/bank transfer with a reference), on or after the credit note's date.

The portal keeps each credit note exactly as Admin issued it (`credit-notes/<id>.json` in R2, hashed in D1) with its line facts, and renders its PDF on first download (`/portal/credit-notes/<id>/pdf`; every role at the branch, the CA included). Configure the Worker with `wrangler secret put INVOICE_COMMANDS_URL` (Admin's `https://…/api/invoice-portal/credit-notes`) and `wrangler secret put INVOICE_COMMANDS_SECRET`; Admin needs the same secret and `INVOICE_COMMANDS_SOURCE` equal to this Worker's `BILLING_SOURCE`. Until both sides are configured, approved requests wait as **approved** and the Owner asks for the credit note later.

### Discuss a record with the CA

**Discussions** (`/portal/discussions`, with the open count on the dashboard) are where the branch Owner, Manager, Developer and CA ask and answer questions. A discussion is about one record of a branch (an invoice, credit note, refund request, cash day, supplier bill or month) or a general topic. Each record has one discussion per branch: its **Discuss** link (invoice search, refund requests, cash day, bill, monthly GST review) opens it, or offers to start it. Everyone who can see the branch, the CA included, can reply, mark it resolved and reopen it; a resolved discussion takes a reply only once reopened. Entries are never edited or deleted, and each shows who wrote it in which role. Apply D1 migration `0034_discussions.sql`. Discussions send no email yet.

### Review a GST registration across assigned branches

Open **GSTIN close review** and select a closed IST month and issuer GSTIN. Each assigned branch displays the latest frozen monthly draft, saved reviewed taxes for the selected GSTIN when those facts are complete, recorded CA feedback and the comparison with the signed billing source check. A missing branch draft, unavailable review data, and a source check that predates the draft remain visible.

Registration coverage requires effective-dated branch-to-GSTIN assignments. The review displays the branches granted to the current user and leaves registration-wide approval and external filing evidence pending. A version 2 draft also shows its credit notes and the net GST for the GSTIN; an older draft says it was saved before drafts held credit notes.

### Prepare GSTR-1 for a GSTIN

Open **GSTR-1 by GSTIN** from the monthly GST review (`/portal/reports/gstr1?gstin=…&month=…`, an ended IST month). The page covers every branch that issued invoices or credit notes under the GSTIN that month, so the reader (Owner, Manager or CA) must hold all of them; otherwise it answers 403. It shows:

- **Table 7 (B2C small, intra-state)** per rate: invoiced taxable value, credit notes, net taxable value, CGST and SGST. Customers are unregistered and served where the branch is, so the place of supply is the GSTIN's state.
- **Table 12 (SAC summary, B2C)** per SAC code and rate, net of credit notes. ₹0 lines (membership sessions) are left out.
- **Table 13 (documents issued)**: each invoice series (`RS/2627`) and credit-note series (`RS/CN2627`) of the month, its first and last number, the count and the numbers missing in between.

**GSTR-1 JSON** (the GST offline tool's layout: `b2cs`, `hsn.hsn_b2c`, `doc_issue`, rupees with two decimals) is offered only when nothing blocks the month: no test (provisional) invoices or credit notes, no invoices needing review, an Admin billing source check taken after the month ended that matches the portal's invoices, no credit note still on its way from Admin, no numbering gaps or unknown numbers, no negative net row and no nil-rated line (Table 8 isn't prepared). The page lists each reason. **Working papers (CSV)** download whenever the month has documents. Every download is recorded in `invoice_report_export` with the SHA-256 of the file served (D1 `0036`). The JSON hasn't been validated against the GST portal: import it into the offline tool and check it there before filing.

The same page shows **GSTR-3B Table 3.1(a)**: outward taxable supplies other than zero-rated, nil-rated and exempt, which is the month's invoices less its credit notes (the Table 7 figures), with the output tax they owe before any input tax credit. Every supply is intra-state to unregistered customers, so there is no integrated tax and no Table 3.2 row. The portal doesn't compute input tax credit (Table 4); the CA takes it from GSTR-2B. A month whose credit notes exceed its invoices is flagged, since GSTR-3B takes no negative value. The **GSTR-3B working paper (CSV)** is offered when nothing blocks the month, like the JSON, and recorded as `gstr3b_csv` (D1 `0039`).

### Track supplier bills and payments

Under **Supplier bills and payments**, choose a branch and the bill's IST month. Owners and managers can enter a bill once, recording any known GST amount as shown on the supplier document. Attach the original PDF, up to 1 MiB, as private evidence. The branch owner records outgoing payments and can void a mistaken bill or payment with a reason. A bill with active payments can be voided after those payment entries are corrected. The register shows billed cost, active payments and remaining balance separately.

Apply `0022_supplier_expenses.sql`. An accountant can read supplier bills, payments and evidence in an assigned branch and download an audited branch/month CSV. The CSV preserves missing GST as a blank amount. Input credit eligibility and GSTR-2B matching remain part of the CA review.

### Review branch settlement activity

Apply migrations through `0029_accountant_settlement_access.sql` before deploying the matching Worker and Admin code. Give the billing service token access to `POST /internal/v1/invoice-events/branch-settlement`. After the signed staff roster has registered the branch, an Admin developer can publish a snapshot under **Integrations → Publish invoice reports → Branch settlement activity** for the branch and IST month.

Open **Branch settlement activity** and select the same branch and month. Owners can see amounts due and receivable alongside membership minutes and Gems. Managers see minutes and Gems for their assigned branch. In **Manage branch access**, the branch owner can choose **Allow settlement access** for a current accountant. The accountant can then read those totals for that branch. The owner can remove the permission immediately, and changing or revoking the accountant role also removes it. The branch access history records explicit settlement grants and removals.

These are activity totals by IST ledger creation date, including reversals. Formal settlement statements, counterparty details and payment recording stay in Admin. Refresh the snapshot when the source changes.

For the current IST month, publish a fresh branch settlement snapshot to see **Membership balances**. The figures cover active memberships sold by the branch as of the snapshot time. Held minutes are reserved for sessions. Used minutes account for corrections. Available minutes exclude held and used minutes. The expiry figure counts available minutes on memberships expiring within the following 30 days. Admin holds the underlying membership and session details.

Deploy the Worker that supports membership balances before deploying the Admin publisher. Keep that Worker version available for rollback after a balance snapshot has been stored. Previously stored snapshots continue to load and can be refreshed for a current balance.

Staging accepted and replayed a signed synthetic current-month balance. It rejected inconsistent totals and a balance submitted as a closed-month report. The actual Admin route also read a disposable PostgreSQL branch, signed and published the expected balances to staging, and wrote one audit record after acknowledgement. D1 held the exact aggregate with no staff grants for the synthetic branch. The deployed Admin instance, managed Neon and staff sign-in still need a hosted check.

### Restore invoice and finance records

Maintain a consistent D1 export and an independent private copy of R2 `records/`, `finance-evidence/`, `original-archive/`, and any retained original documents under `invoices/`. Record the environment, export time, schema version or migration list, object keys, byte lengths and SHA-256 checksums. These copies contain private finance and customer data. The `pdf-cache/` prefix can be rebuilt from verified snapshots.

The synthetic `bun run --filter @rgss/invoice test:runtime` suite rehearses a local D1 SQL export and restore, compares finance rows and access grants, and verifies copies of invoice snapshots and private finance evidence in a different local R2 binding. Run it after `bun run --filter @rgss/invoice build:worker`.

On 2026-11-29, a hosted rehearsal restored one synthetic invoice, one line item and two export audits in a dedicated staging D1 database. Its verifier checked the byte lengths and SHA-256 hashes of the restored invoice snapshot and archived original PDF in the private `rgss-invoice-staging-restore` bucket. It recorded zero email operations. The local restore test also regenerated a PDF from an empty cache. The staging per-object expiry check is pending.

#### Nightly production backup

[Invoice Portal Backup](../../.github/workflows/invoice-backup.yml) runs at 02:15 IST once the `INVOICE_BACKUP_ENABLED` repository variable is `true`, and on demand:

1. [`invoice-d1-snapshot.ts`](../../scripts/backup/invoice-d1-snapshot.ts) reads every D1 table through the D1 query API, page by page in rowid order (month close watermarks are rowids). It uses a read-only token; D1's export API needs broader permission and blocks the database while it runs. The run fails if any table's row count changes while it copies.
2. [`invoice-d1-restore-check.ts`](../../scripts/backup/invoice-d1-restore-check.ts) restores the copy into an empty SQLite database (rows before triggers, original rowids) and checks integrity, foreign keys, row counts and the migration history against the checkout. The workflow uploads the archive to `rgss-backups` under `invoice/d1/YYYY/MM/DD/`, reads it back, compares its SHA-256 and runs the restore check again on the stored copy, then writes a manifest beside it.
3. [`invoice-r2-mirror.sh`](../../scripts/backup/invoice-r2-mirror.sh) copies each object the backup doesn't hold yet from the invoice bucket to `rgss-backups/invoice/r2/`, except `pdf-cache/` (regenerated from the records). It checks each `records/` object against the SHA-256 its key names, and never overwrites or deletes a copy. A backlog drains over several nights at roughly 1,000 objects a run.
4. It keeps the newest 35 snapshots and the first snapshot of every month for good: GST records are kept for 72 months.

Configure, then run it once by hand and check that both restore checks pass:

| Name | Kind | Value |
| --- | --- | --- |
| `INVOICE_BACKUP_ENABLED` | variable | `true` |
| `INVOICE_D1_ACCOUNT_ID`, `INVOICE_R2_ACCOUNT_ID` | variables | the Royal Glow Cloudflare account ID |
| `INVOICE_D1_DATABASE_ID` | variable | the `rgss-invoice-production` database ID |
| `INVOICE_R2_BUCKET` | variable | `rgss-invoices` (the default) |
| `INVOICE_BACKUP_D1_TOKEN` | secret | an API token with Account → D1 → Read only |
| `R2_INVOICE_READ_ACCESS_KEY_ID`, `R2_INVOICE_READ_SECRET_ACCESS_KEY` | secrets | an R2 key with Object Read only, on `rgss-invoices` only |
| `BETTER_STACK_HEARTBEAT_INVOICE_BACKUP` | secret (optional) | a heartbeat that alerts when a night is missed |

It reuses `R2_BACKUP_ACCOUNT_ID` and the `R2_BACKUP_WRITE_*` keys of the weekly database backup. To restore, extract the archive and run `node scripts/backup/invoice-d1-restore-check.ts <dir> restored.sqlite`, which writes a checked SQLite file. Dump it with `sqlite3 restored.sqlite .dump > restore.sql`, delete the dump's `BEGIN TRANSACTION;` and `COMMIT;` lines (D1 refuses them), and load it into a new, empty D1 database with `wrangler d1 execute <database> --remote --file restore.sql`; then follow the steps below. [Import into D1](https://developers.cloudflare.com/d1/best-practices/import-export-data/)

Pause the relevant publishers, portal writes and customer delivery during a planned capture or recovery. Export D1 to SQL with the environment's reviewed Wrangler configuration. Restore into a new isolated database and private bucket first, then confirm migration history, grants, issued snapshots, monthly drafts, statement and supplier histories, refund requests and delivery receipts. Check the hash of each retained object before restoring its original key. Enable delivery after checking the restored receipts and billing cutoff against the publisher. [Cloudflare D1 import and export](https://developers.cloudflare.com/d1/best-practices/import-export-data/)

Cloudflare also provides short-term D1 Time Travel for an in-place rewind. It affects the existing database and requires a separate recovery decision. Preserve the prior bookmark and independent backup. [Cloudflare D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)

### Automatic email queue

An issued event can include `delivery: { "mode": "automatic", "completed": true, "paid": true }`. Only the signed billing producer can request this, and only for a branch whose customer invoice emails were handed to the portal in Admin. Two kinds of invoice qualify: a paid service invoice with a booking, and a paid membership purchase without one. Both need reviewed tax facts and a customer email. Provisional (test) invoices and ₹0 membership session records are never emailed. Omit `delivery` for backfills and import-only events. D1 records the initial email operation in the same batch as the invoice index, and the Worker starts rendering and sending as soon as that batch commits. Set `INVOICE_DISPATCH_ON_INGEST=false` to leave new emails to the sweep. Replaying the same event keeps the original operation.

The scheduled sweep runs every five minutes and retries anything the immediate attempt could not send. Actual sending is off until `INVOICE_EMAIL_ENABLED=true`, `RESEND_API_KEY`, and `RESEND_FROM_EMAIL` are configured. Each attempt requires a private PDF attachment. The queue pins a hash of the provider request, caps attempts, and stops automatic retries 12 hours after the first claim so they stay inside Resend's documented 24-hour idempotency window. `accepted` means Resend returned a provider ID. `uncertain` requires reconciliation before a manual resend. [Resend idempotency](https://resend.com/docs/dashboard/emails/idempotency-keys).

The email uses the same branded message as Admin's invoice email, with a plain-text copy, and attaches the PDF named by the invoice number (for example `RS-2627-000123.pdf`). An incomplete cached PDF produces `attachment_unavailable` before the provider call. After verifying that the immutable snapshot is available, clear the affected `pdf-cache/` object so the next eligible attempt can regenerate it.

#### Hand a branch's invoice emails to the portal

In Admin, the Developer opens **Users & Roles → Invoice portal** at the branch and chooses **Send from the invoice portal**. The switch takes effect for invoices issued from that moment: the issuing transaction records the sender on each invoice, so an invoice issued before the switch stays with Admin and none is sent twice. **Send from the admin portal again** reverses it for later invoices. Before switching, confirm the Worker's email is on (`INVOICE_EMAIL_ENABLED=true` with `RESEND_*` set) and the Resend callbacks work; with email off, handed-over invoices wait in the queue unsent.

After checkout or a membership sale, Admin pushes the issued invoice to the portal straight away. The 15-minute outbox schedule repairs a missed push. The legacy job keeps rendering PDFs for Admin and skips email for portal-owned invoices. Drain and reconcile open operations before any rollback that removes the ownership check. Measure latency and retry behavior in staging before relying on it.
### Resend an archived invoice

An owner or manager can find a booking in **Find invoice**, select **Email invoice**, verify the saved email, and choose **Queue invoice email**. The action applies to assigned branches and requires a paid service invoice or membership purchase with reviewed tax and a customer email captured at issuance. The accountant can download the PDF. The confirmation form queues delivery to the saved address and keeps the invoice snapshot intact. The delivery job regenerates a missing cached PDF before attaching it.

Imported invoices without a Worker delivery intent keep their history view and PDF download. Their resend action is paused by default because the previous sender's history is outside the portal. Set `INVOICE_LEGACY_RESEND_ENABLED=true` after reviewing the legacy delivery and backfill process. Worker-owned automatic invoices use the usual resend eligibility and delivery status checks.

Each confirmation creates one delivery operation. Repeated submissions of that confirmation reuse the operation. The invoice email history shows who requested the resend, when they requested it, and the result. **Accepted by email provider** means Resend accepted the attachment for sending. **Delivered to receiving mail server** is the stronger confirmation supplied by a callback. In-progress, delayed, uncertain, suppressed, and spam-reported emails block new requests for the same invoice. The branch owner can record evidence for an uncertain send and verify it through a signed Resend replay.

Email history shows when Resend rejects a send because its daily or monthly quota is full. Staff can retry a known rejected send after quota is available. An operation with an earlier pinned request stays under delivery review because that request may have reached Resend. Check the shared account's usage before enabling delivery. [Resend usage limits](https://resend.com/docs/api-reference/rate-limit)

Keep dispatch paused and the billing publisher stopped while applying D1 migration `0007_invoice_delivery_operations.sql` and rolling out the matching Worker. The migration preserves existing attempts, provider receipts, and initial send keys. Resume publishing after the operation-aware Worker is live. Roll back delivery only to a Worker compatible with migration `0007`. Before enabling real email, validate staging and verify legacy send ownership using the [implementation plan](../../design/invoicing-modernization-plan.md).

Hosted verification and historical backfill remain pending. Collection and GST metrics depend on the corresponding billing projections. Scope R2 expiry to `pdf-cache/` after the retention and restore checks pass.

### Verify Resend callbacks in staging

1. Apply `0008_invoice_email_callbacks.sql` to the staging D1 database and deploy the callback-aware Worker. The migration keeps existing attempts and provider receipt IDs. Before rolling back below this Worker version, pause dispatch if any tagged operations are still open. Older versions cannot reproduce the tagged request body for those attempts.
2. Configure Resend to use `POST /webhooks/resend` with an environment-specific `RESEND_WEBHOOK_SECRET` stored as a Worker secret. Resend subscriptions select events from the provider team. Verify that the staging subscription covers only approved test traffic. If the account already has a shared receiver, route its invoice callbacks with the original request bytes and matching `svix-id`, `svix-timestamp`, and `svix-signature` headers. Configure only the callback path for provider access. Check that an unsigned request receives HTTP 401 after the signing secret is set. The portal stays behind Google Access and billing paths keep their service-token policies. [Resend webhook configuration](https://resend.com/docs/api-reference/webhooks/create-webhook)
3. Subscribe to `email.sent`, `email.delivery_delayed`, `email.delivered`, `email.bounced`, `email.failed`, `email.suppressed`, and `email.complained`. Verify a synthetic invoice sent to an approved staging email address, then replay a signed event. Check the webhook response, operation history, and delivery result before enabling real sends. [Resend event types](https://resend.com/docs/webhooks/event-types) and [signature verification](https://resend.com/docs/webhooks/verify-webhooks-requests).

The callback records the provider email ID, event ID, linked operation, outcome, and time. New sends carry a stable random tag that can attach a callback to its operation before the HTTP send response arrives. Previously pinned requests keep their original JSON and use the stored provider ID once available. Duplicate deliveries of webhook events reuse the original receipt. A late sent or delayed event cannot replace a final outcome. A suppression or spam report also cancels queued sends for that invoice whose provider requests have yet to be pinned.

### Review an uncertain send

Apply D1 migration `0009_invoice_delivery_reviews.sql` before deploying the review screen. On the invoice email history, the branch owner can see the delivery reference of an uncertain send. In the Resend dashboard, find the webhook message with the matching `data.tags.rgss_invoice_delivery` reference, record its `data.email_id` in the portal, and replay the webhook message. The portal audits who recorded the candidate and whether it matches the signed result. [Resend webhook replay](https://resend.com/docs/webhooks/retries-and-replays#manual-replays).

Recording an email ID never changes delivery status, releases a hold, or sends an email. Only a correctly correlated provider callback updates the operation. A missing webhook message or an older send with no delivery reference stays uncertain. Review works with sending paused and uses the webhook signing secret already configured for the environment.

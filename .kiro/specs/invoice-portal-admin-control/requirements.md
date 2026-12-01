# Invoice portal: admin-managed access and invoice email hand-off

Status: built 30/11/2026 on `feat/invoice-portal-admin-control` (base `origin/dev` at `eff59a8`). Not deployed.

## Background

`apps/invoice` (invoice.theroyalglow.in, Cloudflare Workers, D1, R2, Durable Objects) holds each branch's issued invoices, GST registers and finance records. The first version managed access inside the portal with typed Gmail grants. It locked the Developer out of every data page, gave the admin portal no chartered accountant (CA) role, and emailed invoices only for one branch chosen by two deployment variables, up to about 20 minutes after checkout.

## User requirements (30/11/2026)

- R1. Access to the invoice portal is managed from the admin portal, per branch.
- R2. The admin portal gets a CA role that gives read-only access to the invoice portal.
- R3. Everyone signs in with Google.
- R4. The Developer can view and edit everything; the Owner has more options than the Manager; the CA is read-only.
- R5. The Developer is always katbose.dev@gmail.com.
- R6. When a booking is completed in the admin portal, the invoice portal does the follow-up work, including emailing the customer the invoice PDF.

## Decisions taken as recommended defaults

The user answered R5 and asked to continue without answering the other questions, so these defaults apply (see the repository memory rule on recommended defaults). Revisit any of them on request.

- D1. A CA signs in with any Google account (a CA firm's Google Workspace address works), not only Gmail. The Owner, Manager and Developer use the Google accounts they already use in Admin.
- D2. The Developer has owner-level access at every branch in the invoice portal: every report, export and approval. The Owner keeps approvals for their own branches.
- D3. A CA gets no admin portal access. CAs are added per branch by the branch's Owner or the Developer, at most 10 per branch.
- D4. Paid service invoices and paid membership purchase invoices with reviewed tax rates are emailed automatically. Provisional (test) invoices and ₹0 membership session records are never emailed.
- D5. Which branches the invoice portal emails is a per-branch switch in the admin portal (Developer only). Each invoice records its sender when it is issued, so switching never sends an invoice twice.
- D6. The finance modules Codex built (cash close, statements, refunds, supplier bills, settlements, monthly close) stay as they are.
- D7. Discussion between Owner, Manager, Developer and CA (comments per invoice or month) is the next feature, after this one.

## Acceptance

- A1. Users & Roles shows an Invoice portal panel for the active branch: the Owner and Manager (from their roles), the Developer (to the Developer only), and the branch's CAs.
- A2. The branch's Owner and the Developer add a CA by Google address and remove one after a confirmation. A Manager can't. The branch's Owner, Manager or Developer can't be added as a CA.
- A3. Every change reaches the invoice portal within a minute through a signed roster; a 15-minute schedule repairs a missed push. The portal applies each roster whole, audits every grant it adds, changes or removes, and ignores older rosters.
- A4. The invoice portal's access page is read-only and says access is managed in Admin. The only setting left there is whether a CA sees a branch's settlement amounts (its Owner or the Developer).
- A5. The Developer named by Admin can open every page at every branch. A CA can read and export but cannot email, approve, record or change anything.
- A6. After checkout or a membership sale, Admin pushes the issued invoice to the invoice portal at once. When the branch's emails belong to the portal, the portal renders the PDF and sends the email as the invoice arrives, with the branded message Admin uses and the PDF named by the invoice number. A failure is retried by the five-minute sweep.
- A7. The old variables `INVOICE_AUTOMATIC_EMAIL_BRANCH_ID` and `INVOICE_AUTOMATIC_EMAIL_START_AT` no longer exist.

## Out of scope

- Deploying the Worker, applying migrations to shared environments, Cloudflare Access and Resend configuration (rollout steps are in `design.md`).
- Discussion threads (D7), the CA review of tax rates, and removing the Cloud Run renderer.

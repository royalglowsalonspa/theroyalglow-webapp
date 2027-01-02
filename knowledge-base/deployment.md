# Deployment Pipeline & DevOps Strategy

## Current Production Topology

Royal Glow uses several deployment platforms by design. Only the two Next.js applications run on AWS.

| Component | Current host | Deployment mechanism |
|---|---|---|
| `apps/web` | AWS Lambda + CloudFront + S3 | SST v3 through `.github/workflows/deploy-aws.yml` |
| `apps/admin` | AWS Lambda + CloudFront + S3 | SST v3 through `.github/workflows/deploy-aws.yml` |
| `apps/cms` | Render | Render service deployment |
| `apps/invoice` portal | Cloudflare Workers, D1 and R2 | Wrangler and Google-only Cloudflare Access |
| Documentation | Mintlify | Mintlify Git integration |
| Primary database | Neon PostgreSQL | Forward-only Drizzle migrations |
| Rate limiting and jobs | Upstash Redis + QStash | Redis stores distributed API rate-limit state; QStash schedule registration is separate from app deployment |
| Media, invoice PDFs, backups | Cloudflare R2 | S3-compatible API and backup workflows |
| Authoritative DNS | Cloudflare DNS | SST-managed DNS-only aliases for web and admin |

`apps/web` and `apps/admin` are live in AWS region `ap-southeast-1`. Each `sst.aws.Nextjs` component uses SST's AWS adapter, which wraps OpenNext and provisions the SSR Lambda, CloudFront distribution, S3 assets, routing, ISR support, and revalidation infrastructure. `sst.config.ts` is the infrastructure source of truth.

Cloudflare remains authoritative for DNS and R2. Production web/admin aliases are DNS-only (`proxied: false`), so requests go directly to CloudFront.

## Sources of Truth

| Concern | Authoritative file |
|---|---|
| AWS infrastructure | `sst.config.ts` |
| AWS deployment | `.github/workflows/deploy-aws.yml` |
| CI gates | `.github/workflows/ci.yml`, `.github/workflows/integration.yml`, `.github/workflows/load-test.yml` |
| Database migration | `.github/workflows/migrate.yml`, `.kiro/steering/migration-discipline.md` |
| QStash schedules | `.github/workflows/register-schedules.yml`, `apps/admin/src/lib/jobs/schedules.ts` |
| Weekly backup | `.github/workflows/weekly-backup.yml` |
| Backup restore test | `.github/workflows/monthly-backup-test.yml` |
| Pre-migration backup | `.github/workflows/pre-migration-backup.yml` |
| Production architecture | `M2C/M2AWS.md` |

Documentation must not duplicate workflow internals that can drift. When this guide and an executable file disagree, review the executable file and update this guide.

## Release Strategy

### Deploy is not release

A deployment makes code available in production. A release exposes a feature to users. PostHog feature flags separate those operations:

1. Deploy with the feature flag off.
2. Enable for the Developer role.
3. Enable for Owner and Manager roles.
4. Increase customer exposure while watching errors and business metrics.
5. Enable for everyone.
6. Remove the flag and dead branch after the feature remains stable.

Feature flags are the fastest recovery option for isolated feature defects. They do not replace application rollback for startup failures, broad regressions, security incidents, or incompatible schema changes.

### Branch progression

Code progresses in this order:

```text
dev -> test -> pprd -> prod
```

The matching Neon branches use the same order. `test` and `pprd` may be reset from canonical production under the ratified data-loss policy. `dev` and `prod` are never reset.

## AWS Deployment

### Production workflow

`.github/workflows/deploy-aws.yml` is the single deployment workflow for both Next.js applications. Production releases use:

```bash
bunx sst deploy --stage production
```

The workflow authenticates to AWS through GitHub OIDC. It does not store long-lived AWS access keys. SST deploys the web and admin components declared in `sst.config.ts`, including their CloudFront distributions, Lambda functions, assets, certificates, and DNS records.

A normal release is triggered from the production branch. A rollback uses the workflow's manual dispatch path with a known-good `git_ref`.

### Required GitHub deployment configuration

| Name | Type | Purpose |
|---|---|---|
| `AWS_DEPLOY_ROLE_ARN` | GitHub secret or environment secret | IAM role assumed through GitHub OIDC |
| `CLOUDFLARE_API_TOKEN` | GitHub secret | DNS automation only; scope is Zone:Read + DNS:Edit |
| `CLOUDFLARE_DEFAULT_ACCOUNT_ID` | GitHub Actions variable | Cloudflare account selected by SST's DNS provider |
| `NEXT_PUBLIC_*` values | GitHub Actions variables | Build-time values inlined into browser bundles |

Server-only application values are SST Secrets. Set them before deployment:

```bash
bunx sst secret set <SecretName> <value> --stage production
```

SST stores secret values in AWS Systems Manager Parameter Store and links them to application resources. Never commit values or print them in workflow logs.

### DNS and TLS

Cloudflare remains the authoritative DNS provider. SST manages the required records through the restricted DNS token:

- web and admin aliases are DNS-only and point to their CloudFront distributions;
- ACM validation records are created as required;
- CAA records must allow Amazon certificate issuance;
- Cloudflare proxying must remain disabled for AWS aliases.

CloudFront terminates public TLS with ACM certificates. AWS Shield Standard protects CloudFront at the network and transport layers. Application security controls, rate limiting, CSP, and authentication remain in the Next.js applications and managed dependencies.

### Certificate authorities (CAA)

CAA records name the only certificate authorities allowed to issue for `theroyalglow.in`. They are set at the zone apex, and every subdomain without CAA records of its own inherits them. A CA missing from the list fails **silently at the next renewal**: an existing certificate keeps working until it expires, so nothing breaks until then. The AWS cutover hit exactly this (see `M2C/M2AWS.md`, "CAA widened back out").

Records at the apex on 01/12/2026 (each value has both an `issue` and an `issuewild` record):

| CA value | Needed by | Managed by |
|---|---|---|
| `amazonaws.com` | ACM certificates for web, admin and `www` (CloudFront) | SST's Cloudflare DNS adapter (`createCaa`) on every `sst deploy` |
| `letsencrypt.org` | Render (`cms`) and Mintlify (`docs`, through Cloudflare for SaaS) certificates | Added by hand in Cloudflare |
| `pki.goog` | The same providers, which can also issue through Google Trust Services | Added by hand in Cloudflare |
| `comodoca.com`, `digicert.com`, `ssl.com` (and `letsencrypt.org`, `pki.goog` again) | Cloudflare's own certificates: Universal SSL, the `r2` and `invoice` custom domains | Added automatically by Cloudflare whenever the zone has CAA records; not editable and not listed in the dashboard |

`status.theroyalglow.in` has its own CAA record, `0 issue "letsencrypt.org"`, for BetterStack's status page. It therefore does not inherit the apex list.

**Decision:** CAA stays managed by hand in Cloudflare, apart from SST's `amazonaws.com` pair. Making the whole list declarative would put every CA choice made by Render, Mintlify and BetterStack into `sst.config.ts`, and SST's `createCaa` can't remove records it didn't create. An automated drift check is declined: the list changes only when a subdomain or provider changes, which the checklist below covers, and a scheduled job would just re-run the same public query. Run it whenever a subdomain or provider changes:

```bash
curl -s -H 'accept: application/dns-json' \
  'https://cloudflare-dns.com/dns-query?name=theroyalglow.in&type=CAA' | jq -r '.Answer[].data'
```

**New subdomain checklist:**

1. Find out which CA the hosting provider uses, including any fallback CA. Render and Mintlify use both Let's Encrypt and Google Trust Services.
2. If that CA is missing from the table above, add both an `issue` and an `issuewild` record for it at the apex in Cloudflare **before** the provider's first issue. Then update the table.
3. Add the subdomain to the map in `knowledge-base/architecture.md` (DNS & Routing Summary).
4. After the certificate issues, run the query above and confirm the records are unchanged.

### Deployment verification

Web and Admin share the lockfile's `@opennextjs/aws` adapter. SST and CI
both run `bun run open-next build` in the app directory. CI packages the
Lambda bundles without AWS credentials before a commit can be promoted.
Keep the adapter compatible with Next.js when upgrading either dependency.
The [OpenNext 4.2.2 release](https://github.com/opennextjs/opennextjs-aws/releases/tag/v4.2.2)
introduced the image optimizer changes required by Next.js 16.5.

After each production deployment:

1. Confirm the workflow completed for both Next.js applications.
2. Check `https://theroyalglow.in/api/health`.
3. Check `https://admin.theroyalglow.in/api/health`.
4. Smoke-test the homepage, services, booking deep link, sign-in, and admin login.
5. Verify a local image through `/_next/image?url=%2Flogo.png&w=256&q=75` on both AWS origins, then check the current static assets.
6. Check Sentry, BetterStack, and AWS logs for new failures.
7. Confirm scheduled endpoints and external callbacks still use production domains.

Health responses must not expose credentials, connection strings, stack traces, or customer data.

## Database Migrations

Database migration is a separate, controlled operation. Never hide DDL inside an application deployment.

Mandatory sequence:

```text
generate -> review -> commit -> migrate
```

1. Run `bun run generate` after a schema change.
2. Read and review generated SQL and metadata under `packages/db/migrations/`.
3. Run `bun run drift:reference` when the canonical snapshot changes.
4. Commit schema, migration, journal/snapshot, and fingerprint reference together.
5. Apply committed migrations with `bun run migrate` over `DATABASE_URL_UNPOOLED`.
6. Migrate environments in order: `dev`, `test`, `pprd`, then `prod`.

Use `.github/workflows/migrate.yml` for controlled shared-environment application. Do not use schema push against shared Neon branches. Fix migration mistakes with a new forward migration.

Take a targeted R2 backup before a destructive production migration using `.github/workflows/pre-migration-backup.yml`.

## QStash Schedule Registration

Application deployment and schedule registration are separate concerns. QStash schedules are registered through:

```text
.github/workflows/register-schedules.yml
```

The workflow uses the canonical schedule definitions in `apps/admin/src/lib/jobs/schedules.ts`. A repository administrator should open **Settings → Environments → production-aws**, restrict deployment branches to `prod`, and add the production Upstash QStash token as the environment secret `QSTASH_TOKEN`. SST manages the deployed runtime credential separately. Keep `NEXT_PUBLIC_ADMIN_URL` set to `https://admin.theroyalglow.in`. Set `QSTASH_URL` to the production QStash origin when the account uses a regional endpoint. Leaving the variable unset uses `https://qstash.upstash.io`.

After job route or schedule changes, dispatch `operation=register` from `prod` with dry run enabled. Leave `jobs` blank to inventory every schedule. Before applying, dry-run the exact canonical keys in `jobs` so the preview uses the same scope as the write. Keep that selection and turn dry run off to apply. Run `operation=verify` with the default dry-run setting and an empty `jobs` field to confirm the complete active inventory. Use `operation=signed-canary` with the same inputs to verify one signed delivery without an invoice or customer message. Confirm BetterStack heartbeats separately from the AWS deployment.

## CMS Deployment

`apps/cms` remains on Render at `cms.theroyalglow.in`. AWS deployment must not create, replace, or reconfigure this service.

Before a CMS release:

- verify Render environment values;
- confirm Payload migrations and service-catalogue sync behavior;
- keep `SERVICE_SYNC_ENABLED` enabled except during an intentional rollback or seed operation;
- smoke-test the CMS API and a web service-catalogue read;
- verify Payload sync updates `public.*`, `/api/revalidate` performs Next.js path revalidation, and the direct-Neon `/api/services` response reflects the change;
- do not expect Upstash invalidation: the five-minute catalogue cache is planned, not implemented.

## Invoicing Deployment

The production portal runs at `invoice.theroyalglow.in` on Cloudflare. Use the app runbook for D1 migrations, private R2 bindings and Google Access. Configure and verify the signed PDF origin separately before deploying AWS Admin. [Invoice deployment runbook](../apps/invoice/README.md#prepare-production-worker-configuration) · [Signed Worker renderer](../apps/invoice/README.md#serve-signed-admin-pdf-requests-on-the-worker)

The portable Node renderer can run as a container when an alternate host is needed. Build from the repository root:

```bash
docker build -f apps/invoice/Dockerfile -t rgss-invoicing:local .
```

Required service values include:

- `INVOICE_PDF_HMAC_SECRET`
- `R2_BUCKET_NAME`
- `R2_ENDPOINT`
- `R2_ACCESS_KEY_ID`
- `R2_SECRET_ACCESS_KEY`

Deploy the admin billing download route before switching the renderer. For
production, set `R2_BUCKET_NAME=rgss-invoices` and `R2_INVOICE_ACCESS=private`
on the renderer host, with credentials scoped to that bucket. Leave
`R2_PUBLIC_BASE_URL` unset in private mode. The calling admin workload uses
`INVOICING_SERVICE_URL` and the matching HMAC secret. Verify `/healthz` and
then check signed rendering, the email attachment, and branch-authorized PDF
download using a synthetic invoice in rehearsal.

### Upload bucket cutover

Before changing the bucket in Render, verify the existing `cms/` keys and
all generated image sizes in `rgss-uploads`. Set `R2_BUCKET_NAME=rgss-uploads`
with bucket-scoped credentials and use `R2_MEDIA_PUBLIC_URL` for the HTTPS
origin serving that bucket. For AWS web, the deployment uses
`R2_UPLOAD_BUCKET_NAME` and `R2_UPLOAD_PUBLIC_URL` from GitHub variables.
Confirm that the public origin serves a media object and `/.health`. Existing
absolute links continue to use their saved hostname.

## Backup and Recovery

### Backup layers

| Layer | Frequency | Storage | Purpose |
|---|---|---|---|
| Neon point-in-time recovery | Continuous within plan retention | Neon | Restore to a point before data corruption |
| Weekly `pg_dump` | Weekly | Cloudflare R2 `weekly/` prefix | Off-site database recovery |
| Restore drill | Monthly | Empty PostgreSQL container on the runner | Prove the named backup can be restored in isolation |
| Pre-migration table backup | Before destructive migration | Cloudflare R2 `pre-migration/` prefix | Fast targeted recovery |
| Invoice portal D1 snapshot and R2 record mirror | Nightly, 02:15 IST, once `INVOICE_BACKUP_ENABLED` is set | Cloudflare R2 `rgss-backups` under `invoice/d1/` and `invoice/r2/` | Recover the portal's financial records outside its own resources; each snapshot is restore-checked before and after upload ([invoice README](../apps/invoice/README.md#nightly-production-backup)) |

`.github/workflows/weekly-backup.yml` exports a consistent PostgreSQL snapshot
as a custom-format dump and uses the same snapshot to record migration ledgers,
table counts, financial totals, schema and object reference hashes. It verifies
the R2 upload before publishing the matching manifest. Run
`.github/workflows/monthly-backup-test.yml` with that exact manifest key for
release evidence. The restore runs with no network in an empty PostgreSQL
container, compares the result with the manifest, and removes the local copy.
The R2 invoice and media objects still need their own recovery inventory and
verification. R2 backup credentials are independent of the DNS automation token.

### Recovery decision matrix

| Failure | First response | Expected recovery path |
|---|---|---|
| Isolated feature defect | Disable PostHog flag | No infrastructure change |
| Broad application regression | Redeploy known-good `git_ref` | Manual dispatch of `deploy-aws.yml`, usually 3-5 minutes |
| CloudFront cache still serves old assets | Verify deployment, then invalidate affected paths if necessary | Preserve immutable asset caching where possible |
| Bad migration without data corruption | Fix forward with a new migration | Follow full migration sequence |
| Data corruption | Stop writes and use Neon point-in-time recovery | Validate recovery branch before switching application URLs |
| Neon regional incident | Restore latest verified R2 dump to an emergency database | Update SST Secrets and redeploy |
| CMS regression | Roll back the Render service | Web/admin remain on AWS |
| Invoice renderer regression | Restore the last verified Worker version or switch Admin to the signed Node renderer | Both renderers use the same private invoice object keys |

### Application rollback

Do not reverse infrastructure manually. Select the last known-good commit and dispatch `.github/workflows/deploy-aws.yml` with that `git_ref`. SST reconciles infrastructure and application artifacts from source. Run health checks and smoke tests after rollback.

A rollback does not reverse a database migration. Schema compatibility must be considered before redeploying older application code.

## Observability

| Signal | System | Action |
|---|---|---|
| Availability | BetterStack monitors | Alert on timeout or unhealthy response |
| Application errors | Sentry | Compare error rate and new issue fingerprints to pre-deploy baseline |
| Runtime logs | AWS logging for Lambda; Render and Cloud Run logs for their services | Correlate by request ID |
| Product behavior | PostHog | Watch conversion and feature-flag cohorts |
| Jobs | BetterStack heartbeats + QStash logs | Investigate missed or failed deliveries |
| Database | Neon metrics and query logs | Watch connection, latency, and compute behavior |
| CDN/runtime | CloudFront and Lambda metrics | Watch 4xx/5xx rates, duration, throttling, and cache behavior |
| Alerts | CloudWatch alarms → SNS topic `rgss-production-alarms` | See below |

### CloudWatch alarms

`sst.config.ts` declares six alarms on the `production` stage only. Each notifies the SNS topic `rgss-production-alarms` both when it fires and when it recovers.

| Alarm | Fires when |
|---|---|
| `rgss-web-server-errors`, `rgss-admin-server-errors` | The server Lambda has 3 or more errors (including timeouts) in 5 minutes |
| `rgss-web-server-throttles`, `rgss-admin-server-throttles` | The server Lambda throttles any request in 5 minutes |
| `rgss-web-isr-revalidation-backlog`, `rgss-admin-isr-revalidation-backlog` | The ISR revalidation queue's oldest message is 15 minutes old |

Missing data counts as healthy, so quiet periods stay `OK`. To receive alerts, set the `ALARM_EMAIL` repository variable before a deploy and click the confirmation link AWS mails to it. To test the whole path, force one alarm and watch for the email:

```bash
aws cloudwatch set-alarm-state --region ap-southeast-1 \
  --alarm-name rgss-web-server-errors --state-value ALARM --state-reason "Alert path test"
```

The next evaluation returns the alarm to `OK` on its own.

## Production Release Checklist

Before deployment:

- CI gates are green.
- Required review and production approval are complete.
- SST Secrets and build-time variables exist for production.
- Cloudflare DNS token has only Zone:Read and DNS:Edit permissions.
- A migration is committed and reviewed when schema changed.
- A pre-migration backup exists for destructive DDL.
- Feature flags and rollback commit are identified.

After deployment:

- web and admin health checks pass;
- critical customer and admin journeys pass smoke testing;
- Sentry and BetterStack remain green;
- CloudFront and Lambda show no abnormal error or throttle spike;
- QStash schedules still target valid routes;
- CMS remains healthy on Render;
- the Cloudflare invoice portal and configured signed PDF origin pass their separate checks;
- R2 media, PDF, and backup access still works.

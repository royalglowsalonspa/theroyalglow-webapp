/************************************************************
 * Author       : KATABATHUNI BOSE
 * Date         : Created - 04-06-2026 & Updated - 04-06-2026
 *
 * Project      : theroyalglow-webapp
 * Module Name  : env (admin)
 * Scope        : Environment Configuration
 *
 * Description  : Build-time validated environment variables using t3-env
 *                with Zod schemas for both server and client variables,
 *                scoped to the admin app (admin.theroyalglow.in).
 *
 * Responsibilities :
 * - Define and validate all admin server-side env vars at build time
 * - Define and validate all admin NEXT_PUBLIC_ client-side env vars
 * - Provide a single typed import for the entire admin app
 *
 * Features / Functionality :
 * - DB / auth / OAuth / realtime / rate-limit / webhook-signing vars
 * - Background-job runtime vars (QStash publish token, invoice-pdf render
 *   service URL + HMAC secret) for the relocated /api/jobs surface
 * - Client vars (admin origin URL, Sentry DSN, Google + Ably keys)
 * - SKIP_ENV_VALIDATION escape hatch for CI/Docker builds
 *
 * Tech Stack   : @t3-oss/env-nextjs, Zod
 * Layer        : Infrastructure (Configuration)
 *
 * Dependencies : @t3-oss/env-nextjs, zod
 *
 * Notes        :
 * - Never use process.env directly — always import from this file
 * - Admin shares DATABASE_URL(_UNPOOLED) and BETTER_AUTH_SECRET with web
 * - Customer-only tracking vars (Meta Pixel, PostHog, Clarity) are
 *   intentionally EXCLUDED — they are exclusive to apps/web (Req 12.5)
 * - Web Push is sent from admin: VAPID_PRIVATE_KEY, VAPID_SUBJECT and
 *   NEXT_PUBLIC_VAPID_PUBLIC_KEY reach it through sst.config.ts and are read
 *   with guarded process.env in lib/notifications/providers/webpush.ts, so
 *   they are not validated here (push degrades to off when they are unset)
 ************************************************************/
import { createEnv } from '@t3-oss/env-nextjs'
import { z } from 'zod'

export const env = createEnv({
  server: {
    // Database (same Neon branch as web — Req 12.2). The pooled URL is the
    // only connection the admin runtime uses: it runs no DDL and no
    // session-scoped work. Migrations take the direct URL in GitHub Actions.
    DATABASE_URL: z.string().url(),
    // Auth (Better Auth) — same BETTER_AUTH_SECRET value as web (Req 4.2)
    BETTER_AUTH_SECRET: z.string().min(32),
    BETTER_AUTH_URL: z.string().url(),
    // Auth (Google OAuth) — shared OAuth app
    GOOGLE_OAUTH_CLIENT_ID: z.string().min(1),
    GOOGLE_OAUTH_CLIENT_SECRET: z.string().min(1),
    // Realtime (Ably) — shared realtime key
    ABLY_PRIVATE_KEY: z.string().min(1),
    // Rate limiting (Upstash Redis)
    UPSTASH_REDIS_REST_URL: z.string().url(),
    UPSTASH_REDIS_REST_TOKEN: z.string().min(1),
    // Webhook HMAC verification (QStash)
    QSTASH_CURRENT_SIGNING_KEY: z.string().min(1),
    QSTASH_NEXT_SIGNING_KEY: z.string().min(1),
    // QStash publish token — used by the relocated background-job runtime:
    // schedule registration (scripts/register-schedules.ts) and the triggered
    // enqueue helper (lib/jobs/enqueue.ts) both publish with this. Required so
    // the admin runtime can register and enqueue jobs (mirrors apps/web).
    QSTASH_TOKEN: z.string().min(1),
    // Invoice PDF render service (Worker or Node, apps/invoice). The Worker
    // requires a PDF before Admin sends email. Legacy delivery allows fallback.
    INVOICING_SERVICE_URL: z.string().url().optional(),
    INVOICE_PDF_HMAC_SECRET: z.string().min(1).optional(),
    INVOICE_PDF_ACCESS_CLIENT_ID: z.string().trim().min(1).optional(),
    INVOICE_PDF_ACCESS_CLIENT_SECRET: z.string().trim().min(1).optional(),
    INVOICE_ROSTER_URL: z.url({ protocol: /^https$/ }).optional(),
    INVOICE_ROSTER_SOURCE: z.string().trim().min(1).max(32).optional(),
    INVOICE_ROSTER_SECRET: z.string().min(32).optional(),
    INVOICE_ROSTER_ACCESS_CLIENT_ID: z.string().min(1).optional(),
    INVOICE_ROSTER_ACCESS_CLIENT_SECRET: z.string().min(1).optional(),
    INVOICE_EVENTS_URL: z
      .url({ protocol: /^https$/ })
      .refine((value) => {
        const endpoint = URL.parse(value)
        return (
          endpoint !== null && endpoint.href === `${endpoint.origin}/internal/v1/invoice-events`
        )
      }, 'Use the full HTTPS invoice events endpoint')
      .optional(),
    INVOICE_EVENTS_SOURCE: z.string().trim().min(1).max(32).optional(),
    INVOICE_EVENTS_SECRET: z.string().min(32).optional(),
    INVOICE_EVENTS_ACCESS_CLIENT_ID: z.string().min(1).optional(),
    INVOICE_EVENTS_ACCESS_CLIENT_SECRET: z.string().min(1).optional(),
    // Signed credit-note requests from the invoice portal (finance-platform
    // SM-5). The source must equal the portal's BILLING_SOURCE.
    INVOICE_COMMANDS_SOURCE: z.string().trim().min(1).max(32).optional(),
    INVOICE_COMMANDS_SECRET: z.string().min(32).optional(),
  },
  client: {
    // Admin origin (https://admin.theroyalglow.in in prod — Req 12.3)
    NEXT_PUBLIC_APP_URL: z.string().url(),
    // Separate admin Sentry project (Req 6.6, 12.3). Named with an ADMIN_
    // infix (distinct from apps/web's NEXT_PUBLIC_SENTRY_DSN) so the two
    // projects' DSNs are unambiguous across the monorepo/deploy dashboards.
    // Optional: the admin boots without it; Sentry is simply disabled.
    NEXT_PUBLIC_ADMIN_SENTRY_DSN: z.string().url().optional(),
    // Google One Tap (if used)
    NEXT_PUBLIC_GOOGLE_CLIENT_ID: z.string().min(1),
    // Client realtime
    NEXT_PUBLIC_ABLY_KEY: z.string().min(1),
  },
  runtimeEnv: {
    DATABASE_URL: process.env.DATABASE_URL,
    BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
    BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
    GOOGLE_OAUTH_CLIENT_ID: process.env.GOOGLE_OAUTH_CLIENT_ID,
    GOOGLE_OAUTH_CLIENT_SECRET: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
    ABLY_PRIVATE_KEY: process.env.ABLY_PRIVATE_KEY,
    UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL,
    UPSTASH_REDIS_REST_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN,
    QSTASH_CURRENT_SIGNING_KEY: process.env.QSTASH_CURRENT_SIGNING_KEY,
    QSTASH_NEXT_SIGNING_KEY: process.env.QSTASH_NEXT_SIGNING_KEY,
    QSTASH_TOKEN: process.env.QSTASH_TOKEN,
    INVOICING_SERVICE_URL: process.env.INVOICING_SERVICE_URL,
    INVOICE_PDF_HMAC_SECRET: process.env.INVOICE_PDF_HMAC_SECRET,
    INVOICE_PDF_ACCESS_CLIENT_ID: process.env.INVOICE_PDF_ACCESS_CLIENT_ID,
    INVOICE_PDF_ACCESS_CLIENT_SECRET: process.env.INVOICE_PDF_ACCESS_CLIENT_SECRET,
    INVOICE_ROSTER_URL: process.env.INVOICE_ROSTER_URL,
    INVOICE_ROSTER_SOURCE: process.env.INVOICE_ROSTER_SOURCE,
    INVOICE_ROSTER_SECRET: process.env.INVOICE_ROSTER_SECRET,
    INVOICE_ROSTER_ACCESS_CLIENT_ID: process.env.INVOICE_ROSTER_ACCESS_CLIENT_ID,
    INVOICE_ROSTER_ACCESS_CLIENT_SECRET: process.env.INVOICE_ROSTER_ACCESS_CLIENT_SECRET,
    INVOICE_EVENTS_URL: process.env.INVOICE_EVENTS_URL,
    INVOICE_EVENTS_SOURCE: process.env.INVOICE_EVENTS_SOURCE,
    INVOICE_EVENTS_SECRET: process.env.INVOICE_EVENTS_SECRET,
    INVOICE_EVENTS_ACCESS_CLIENT_ID: process.env.INVOICE_EVENTS_ACCESS_CLIENT_ID,
    INVOICE_EVENTS_ACCESS_CLIENT_SECRET: process.env.INVOICE_EVENTS_ACCESS_CLIENT_SECRET,
    INVOICE_COMMANDS_SOURCE: process.env.INVOICE_COMMANDS_SOURCE,
    INVOICE_COMMANDS_SECRET: process.env.INVOICE_COMMANDS_SECRET,
    NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
    NEXT_PUBLIC_ADMIN_SENTRY_DSN: process.env.NEXT_PUBLIC_ADMIN_SENTRY_DSN,
    NEXT_PUBLIC_GOOGLE_CLIENT_ID: process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID,
    NEXT_PUBLIC_ABLY_KEY: process.env.NEXT_PUBLIC_ABLY_KEY,
  },
  // Treat '' as "not set". GitHub Actions renders an unset `vars.FOO` as an
  // EMPTY STRING in a workflow `env:` block, so every optional variable that
  // has no repo variable arrives as '' rather than absent. This is what broke
  // the first AWS deploy: INVOICING_SERVICE_URL and NEXT_PUBLIC_ADMIN_SENTRY_DSN
  // were both '' and `.url()` rejected them, so `next build` died collecting
  // page data for /api/jobs/invoice-pdf.
  emptyStringAsUndefined: true,
  skipValidation: !!process.env.SKIP_ENV_VALIDATION,
})

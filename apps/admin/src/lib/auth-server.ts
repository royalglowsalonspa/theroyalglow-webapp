/************************************************************
 * Author       : KATABATHUNI BOSE
 * Date         : Created - 04-06-2026 & Updated - 04-06-2026
 *
 * Project      : theroyalglow-webapp
 * Module Name  : auth-server (admin)
 * Scope        : Authentication
 *
 * Description  : Server-side Better Auth configuration for the admin app
 *                (admin.theroyalglow.in). Mirrors the web auth-server base
 *                config (Google OAuth, Drizzle adapter, RBAC dash plugin,
 *                session caching) and ADDS cross-subdomain cookies so a
 *                session created on theroyalglow.in is recognised on
 *                admin.theroyalglow.in without re-authenticating.
 *
 * Responsibilities :
 * - Configure Better Auth with Drizzle ORM + the SAME Neon DB as web
 * - Use the SAME BETTER_AUTH_SECRET as web so both apps validate one token
 * - Set up Google OAuth social provider
 * - Enable admin dashboard plugin + Google One Tap
 * - Share the session cookie across *.theroyalglow.in subdomains (Req 4.1, 4.8)
 *
 * Features / Functionality :
 * - Google OAuth authentication
 * - Google One Tap sign-in (verifies the GSI ID token server-side)
 * - Cookie-based session caching (5-min TTL)
 * - Cross-subdomain cookie scope `.theroyalglow.in` (prod), omitted in local dev
 * - Admin dashboard via @better-auth/infra dash plugin
 * - Rate limits in Upstash Redis, keyed by the CloudFront-verified viewer IP;
 *   the auth route strips any address header the edge secret doesn't vouch for
 *
 * Tech Stack   : TypeScript, Better Auth, Drizzle ORM, Neon PostgreSQL
 * Layer        : API Infrastructure
 *
 * Dependencies : @better-auth/infra, @rgss/db, better-auth, better-auth/adapters/drizzle
 *
 * Notes        :
 * - The cross-subdomain cookie domain is derived from env: it is set to
 *   `.theroyalglow.in` in production (or an explicit COOKIE_DOMAIN override)
 *   and OMITTED in local dev so cookies still bind to `localhost`.
 ************************************************************/

import { buildCrossSubdomainAdvanced, CLIENT_IP_HEADER } from '@rgss/business'
import { db } from '@rgss/db'
import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { createAuthRateLimitStorage } from './auth-rate-limit'
import { authDatabaseSchema, createAuthSchemaOptions } from './auth-schema-options'

const rateLimitStorage = createAuthRateLimitStorage('auth:admin')

export const auth = betterAuth({
  ...createAuthSchemaOptions({
    clientId: process.env.GOOGLE_OAUTH_CLIENT_ID ?? '',
    clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET ?? '',
  }),
  database: drizzleAdapter(db, {
    provider: 'pg',
    schema: authDatabaseSchema,
  }),
  // Read directly from process.env (mirrors apps/web) so BOTH apps sign and
  // verify the session cookie with the SAME secret — required for the shared
  // cross-subdomain (and cross-port, on localhost) session to validate here.
  secret: process.env.BETTER_AUTH_SECRET,
  baseURL: process.env.BETTER_AUTH_URL ?? 'http://localhost:3001',
  session: {
    cookieCache: {
      enabled: true,
      maxAge: 5 * 60,
    },
  },
  advanced: {
    ...buildCrossSubdomainAdvanced(process.env.COOKIE_DOMAIN, process.env.NODE_ENV),
    // X-Forwarded-For is viewer-controlled; read only the verified address.
    ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
  },
  // Better Auth's defaults (production only): 100 requests per 10 s per IP and
  // path, and 3 per 10 s for sign-in. Without Redis it keeps them in memory.
  rateLimit: {
    ...(rateLimitStorage && { customStorage: rateLimitStorage }),
    // The middleware checks every page's session with its own request back
    // through CloudFront, so all of those share the Lambda's address. Limiting
    // them would sign staff out at busy moments; the route stays unlimited.
    customRules: { '/get-session': false },
  },
})

export type Session = typeof auth.$Infer.Session

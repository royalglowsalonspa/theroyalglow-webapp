/************************************************************
 * Author       : KATABATHUNI BOSE
 * Date         : Created - 04-06-2026 & Updated - 04-06-2026
 *
 * Project      : theroyalglow-webapp
 * Module Name  : auth-server
 * Scope        : Authentication
 *
 * Description  : Server-side Better Auth configuration with Google OAuth,
 *                Drizzle adapter, RBAC dash plugin, and session management.
 *
 * Responsibilities :
 * - Configure Better Auth with Drizzle ORM + Neon PostgreSQL
 * - Set up Google OAuth social provider
 * - Enable admin dashboard plugin
 * - Export typed Session type for server-side usage
 *
 * Features / Functionality :
 * - Google OAuth authentication
 * - Google One Tap sign-in (verifies the GSI ID token server-side)
 * - Cookie-based session caching (5-min TTL)
 * - Admin dashboard via @better-auth/infra dash plugin
 * - Rate limits in Upstash Redis, keyed by the CloudFront-verified viewer IP;
 *   the auth route strips any address header the edge secret doesn't vouch for
 *
 * Tech Stack   : TypeScript, Better Auth, Drizzle ORM, Neon PostgreSQL
 * Layer        : API Infrastructure
 *
 * Dependencies : @better-auth/infra, @rgss/db, better-auth, better-auth/adapters/drizzle
 *
 * Notes        : None
 ************************************************************/

import { buildCrossSubdomainAdvanced, CLIENT_IP_HEADER } from '@rgss/business'
import { db } from '@rgss/db'
import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { createAuthRateLimitStorage } from './auth-rate-limit'
import { authDatabaseSchema, createAuthSchemaOptions } from './auth-schema-options'

const rateLimitStorage = createAuthRateLimitStorage('auth:web')

export const auth = betterAuth({
  ...createAuthSchemaOptions({
    clientId: process.env.GOOGLE_OAUTH_CLIENT_ID ?? '',
    clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET ?? '',
  }),
  database: drizzleAdapter(db, {
    provider: 'pg',
    schema: authDatabaseSchema,
  }),
  secret: process.env.BETTER_AUTH_SECRET,
  baseURL: process.env.BETTER_AUTH_URL ?? 'http://localhost:3000',
  advanced: {
    ...buildCrossSubdomainAdvanced(process.env.COOKIE_DOMAIN, process.env.NODE_ENV),
    // X-Forwarded-For is viewer-controlled; read only the verified address.
    ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
  },
  // Better Auth's defaults (production only): 100 requests per 10 s per IP and
  // path, and 3 per 10 s for sign-in. Without Redis it keeps them in memory.
  ...(rateLimitStorage && { rateLimit: { customStorage: rateLimitStorage } }),
  session: {
    cookieCache: {
      enabled: true,
      maxAge: 5 * 60,
    },
  },
})

export type Session = typeof auth.$Infer.Session

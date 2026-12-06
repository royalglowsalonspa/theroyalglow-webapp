/************************************************************
 * Author       : KATABATHUNI BOSE
 * Date         : Created - 04-06-2026 & Updated - 04-06-2026
 *
 * Project      : theroyalglow-webapp
 * Module Name  : GET|POST /api/auth/[...all]
 * Scope        : API — Public
 *
 * Description  : Better Auth catch-all route handler that delegates all
 *                authentication operations (sign-in, sign-out, session, OAuth callbacks).
 *
 * Responsibilities :
 * - Delegate all auth-related HTTP requests to Better Auth
 * - Handle Google OAuth callback flow
 * - Manage session creation and destruction
 *
 * Features / Functionality :
 * - Google OAuth sign-in/sign-out
 * - Session management (cookie-based, HttpOnly)
 * - Automatic route matching via Better Auth's internal router
 *
 * Tech Stack   : Next.js 16 (Route Handler)
 * Layer        : API (Thin Orchestrator)
 *
 * Dependencies : @/lib/auth-rate-limit, @/lib/auth-server, better-auth/next-js
 *
 * Notes        :
 * - A passthrough to Better Auth, except that an unverified viewer-address
 *   header is removed first: Better Auth keys rate limits on that header.
 ************************************************************/

import { toNextJsHandler } from 'better-auth/next-js'
import { withTrustedClientIp } from '@/lib/auth-rate-limit'
import { auth } from '@/lib/auth-server'

const handler = toNextJsHandler(auth)

export const GET = (req: Request) => handler.GET(withTrustedClientIp(req))
export const POST = (req: Request) => handler.POST(withTrustedClientIp(req))

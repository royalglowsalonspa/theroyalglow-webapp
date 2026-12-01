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
 * Dependencies : @/lib/auth-server, better-auth/next-js
 *
 * Notes        :
 * - A passthrough to Better Auth, after settling the edge headers: Better
 *   Auth keys its rate limit on the viewer address, so an address the edge
 *   didn't vouch for is removed first (#189, #191).
 ************************************************************/

import { withVerifiedViewer } from '@rgss/business'
import { toNextJsHandler } from 'better-auth/next-js'
import { auth } from '@/lib/auth-server'

const handlers = toNextJsHandler(auth)

export const GET = (request: Request) =>
  handlers.GET(withVerifiedViewer(request, process.env.EDGE_VIEWER_TOKEN))
export const POST = (request: Request) =>
  handlers.POST(withVerifiedViewer(request, process.env.EDGE_VIEWER_TOKEN))

/************************************************************
 * Author       : KATABATHUNI BOSE
 * Date         : Created - 01-12-2026 & Updated - 01-12-2026
 *
 * Project      : theroyalglow-webapp
 * Module Name  : auth-rate-limit (admin)
 * Scope        : Authentication
 *
 * Description  : Better Auth's rate limiter keeps its counters in memory by
 *                default. On Lambda that memory resets with each cold start and
 *                is never shared between instances, so /api/auth/* was in
 *                effect unthrottled. This storage keeps the counters in
 *                Upstash Redis, and the request wrapper leaves Better Auth only
 *                a CloudFront-verified viewer IP to key them by.
 *
 * Responsibilities :
 * - Count each Better Auth rule (window, max) atomically in Upstash
 * - Allow the request, with an error log, when Redis cannot answer
 * - Remove an address header the edge secret does not vouch for
 *
 * Features / Functionality :
 * - createAuthRateLimitStorage(prefix), withTrustedClientIp(req)
 *
 * Tech Stack   : TypeScript, @upstash/ratelimit, @upstash/redis
 * Layer        : API Infrastructure
 *
 * Dependencies : @rgss/business, @rgss/logger, @upstash/ratelimit, @upstash/redis
 *
 * Notes        : Reads UPSTASH_REDIS_REST_* from process.env, like the API
 *                limiter, so local development without Redis keeps Better
 *                Auth's own memory storage. Better Auth enables rate limiting
 *                only in production.
 ************************************************************/

import { CLIENT_IP_HEADER, trustedClientIp } from '@rgss/business'
import { createLogger } from '@rgss/logger'
import { Ratelimit } from '@upstash/ratelimit'
import { Redis } from '@upstash/redis'

const logger = createLogger({
  service: 'admin:auth:rate-limit',
  environment: process.env.NODE_ENV ?? 'development',
})

type Rule = { window: number; max: number }
type Decision = { allowed: boolean; retryAfter: number | null }
type Environment = Readonly<Record<string, string | undefined>>

/**
 * Better Auth `rateLimit.customStorage` backed by Upstash, or undefined when
 * Redis is not configured. Each rule gets its own fixed window.
 */
export function createAuthRateLimitStorage(prefix: string, env: Environment = process.env) {
  const url = env.UPSTASH_REDIS_REST_URL?.trim()
  const token = env.UPSTASH_REDIS_REST_TOKEN?.trim()
  if (!(url && token)) return undefined
  const redis = new Redis({ url, token })
  const limiters = new Map<string, Ratelimit>()
  return {
    async consume(key: string, { window, max }: Rule): Promise<Decision> {
      const rule = `${window}s:${max}`
      let limiter = limiters.get(rule)
      if (!limiter) {
        limiter = new Ratelimit({
          redis,
          limiter: Ratelimit.fixedWindow(max, `${window} s`),
          prefix: `${prefix}:${rule}`,
          analytics: false,
        })
        limiters.set(rule, limiter)
      }
      try {
        const { success, reset } = await limiter.limit(key)
        if (success) return { allowed: true, retryAfter: null }
        return { allowed: false, retryAfter: Math.max(1, Math.ceil((reset - Date.now()) / 1000)) }
      } catch (error) {
        // An outage must not lock everyone out of sign-in. Memory counters
        // would not protect Lambda either, so this is no weaker than before.
        logger.error('Auth rate-limit check failed; allowing the request', {
          error: error instanceof Error ? error.message : String(error),
        })
        return { allowed: true, retryAfter: null }
      }
    },
  }
}

/**
 * The request with its viewer-address header removed unless the edge secret
 * vouches for it. Better Auth reads only that header for rate limits and
 * session IPs, so a request that skipped CloudFront cannot choose its key.
 */
export function withTrustedClientIp(
  req: Request,
  edgeSecret: string | undefined = process.env.RGSS_EDGE_SECRET,
): Request {
  if (!req.headers.has(CLIENT_IP_HEADER) || trustedClientIp(req.headers, edgeSecret) !== null) {
    return req
  }
  const headers = new Headers(req.headers)
  headers.delete(CLIENT_IP_HEADER)
  return new Request(req, { headers })
}

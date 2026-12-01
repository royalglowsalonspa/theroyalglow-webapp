/************************************************************
 * Project      : theroyalglow-webapp
 * Module Name  : auth-rate-limit
 * Scope        : Authentication
 *
 * Description  : Better Auth's rate-limit storage on the shared Upstash Redis
 *                (#189), so its limits hold across Lambda instances and cold
 *                starts. Mirrors apps/web/src/lib/auth-rate-limit.ts; the rule
 *                and the fallback live in @rgss/business.
 *
 * Notes        : Reads UPSTASH_REDIS_REST_URL / _TOKEN from process.env, like
 *                the API limiter, so a build or local run without Upstash keeps
 *                Better Auth's default in-memory storage.
 ************************************************************/

import { createAuthRateLimitStorage } from '@rgss/business'
import { createLogger } from '@rgss/logger'
import { Ratelimit } from '@upstash/ratelimit'
import { Redis } from '@upstash/redis'

const logger = createLogger({
  service: 'admin:auth:rate-limit',
  environment: process.env.NODE_ENV ?? 'development',
})

/** Better Auth `rateLimit.customStorage` on Upstash, or nothing when Upstash isn't configured. */
export function authRateLimitStorage() {
  const url = process.env.UPSTASH_REDIS_REST_URL
  const token = process.env.UPSTASH_REDIS_REST_TOKEN
  if (!url || !token) return {}
  const redis = new Redis({ url, token })
  const limiters = new Map<string, Ratelimit>()
  return {
    customStorage: createAuthRateLimitStorage(
      (key, { window, max }) => {
        const rule = `${max}:${window}`
        let limiter = limiters.get(rule)
        if (!limiter) {
          limiter = new Ratelimit({
            redis,
            limiter: Ratelimit.slidingWindow(max, `${window} s`),
            prefix: 'auth',
            analytics: false,
          })
          limiters.set(rule, limiter)
        }
        return limiter.limit(key)
      },
      (error) =>
        logger.error('Upstash auth rate-limit check failed; deciding from this instance', {
          error: error instanceof Error ? error.message : String(error),
        }),
    ),
  }
}

/************************************************************
 * Project      : theroyalglow-webapp
 * Module Name  : business/auth/auth-rate-limit
 * Scope        : Business Logic (pure)
 *
 * Description  : Better Auth's rate limit for apps/web and apps/admin (#189).
 *                Better Auth keeps its counters in memory unless given a
 *                storage, and on Lambda every instance has its own memory, so
 *                the limit didn't hold across instances or cold starts. Both
 *                apps give it a storage over their shared Upstash limiter.
 *
 * Notes        : Pure — the shared limiter is injected by each app.
 ************************************************************/

/** A Better Auth rate-limit rule: at most `max` requests per `window` seconds. */
export type AuthRateLimitRule = { window: number; max: number }

/** Better Auth's decision for one request. */
export type AuthRateLimitDecision = { allowed: boolean; retryAfter: number | null }

/** A shared limiter's answer for one request; `reset` is when its window frees up, in epoch ms. */
export type SharedLimit = (
  key: string,
  rule: AuthRateLimitRule,
) => Promise<{ success: boolean; reset: number }>

/**
 * The limits both apps give Better Auth, per viewer address and path. Better
 * Auth's own stricter rules still apply to sign-in and sign-up (3 per 10 s).
 * Session checks aren't limited: the admin middleware checks every page
 * through its own origin, so those checks all arrive from the server's
 * address, and a check without a valid signed cookie never reaches the
 * database.
 */
export const AUTH_RATE_LIMIT = {
  window: 60,
  max: 100,
  customRules: { '/get-session': false },
} as const

/** Most keys the per-instance fallback keeps before it starts over. */
const MAX_LOCAL_KEYS = 10_000

/**
 * A Better Auth rate-limit storage over a shared limiter. When the shared
 * limiter fails, that request is decided from this instance's memory instead
 * (best-effort, never open) and `onError` hears about it.
 */
export function createAuthRateLimitStorage(
  limit: SharedLimit,
  onError: (error: unknown) => void,
  now: () => number = Date.now,
) {
  const local = new Map<string, { count: number; start: number }>()

  function fromMemory(key: string, { window, max }: AuthRateLimitRule): AuthRateLimitDecision {
    const at = now()
    const windowMs = window * 1000
    const hit = local.get(key)
    if (!hit || at - hit.start >= windowMs) {
      if (local.size >= MAX_LOCAL_KEYS) local.clear()
      local.set(key, { count: 1, start: at })
      return { allowed: true, retryAfter: null }
    }
    if (hit.count >= max) {
      return {
        allowed: false,
        retryAfter: Math.max(1, Math.ceil((hit.start + windowMs - at) / 1000)),
      }
    }
    hit.count += 1
    return { allowed: true, retryAfter: null }
  }

  return {
    async consume(key: string, rule: AuthRateLimitRule): Promise<AuthRateLimitDecision> {
      try {
        const result = await limit(key, rule)
        return result.success
          ? { allowed: true, retryAfter: null }
          : { allowed: false, retryAfter: Math.max(1, Math.ceil((result.reset - now()) / 1000)) }
      } catch (error) {
        onError(error)
        return fromMemory(key, rule)
      }
    },
  }
}

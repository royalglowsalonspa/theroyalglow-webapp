import { describe, expect, it, vi } from 'vitest'
import { AUTH_RATE_LIMIT, createAuthRateLimitStorage } from './auth-rate-limit'

const rule = { window: 10, max: 2 }

describe('createAuthRateLimitStorage', () => {
  it('answers from the shared limiter', async () => {
    let clock = 1_000_000
    const limit = vi
      .fn()
      .mockResolvedValueOnce({ success: true, reset: clock + 10_000 })
      .mockResolvedValueOnce({ success: false, reset: clock + 4_200 })
    const storage = createAuthRateLimitStorage(limit, vi.fn(), () => clock)
    expect(await storage.consume('203.0.113.7/sign-in/social', rule)).toEqual({
      allowed: true,
      retryAfter: null,
    })
    expect(await storage.consume('203.0.113.7/sign-in/social', rule)).toEqual({
      allowed: false,
      retryAfter: 5,
    })
    expect(limit).toHaveBeenCalledWith('203.0.113.7/sign-in/social', rule)
    clock += 10_000
    limit.mockResolvedValueOnce({ success: false, reset: clock - 1 })
    expect((await storage.consume('k', rule)).retryAfter).toBe(1)
  })

  it('decides from memory, never open, when the shared limiter fails', async () => {
    let clock = 0
    const onError = vi.fn()
    const failure = new Error('redis unreachable')
    const storage = createAuthRateLimitStorage(
      vi.fn().mockRejectedValue(failure),
      onError,
      () => clock,
    )
    expect((await storage.consume('k', rule)).allowed).toBe(true)
    expect((await storage.consume('k', rule)).allowed).toBe(true)
    expect(await storage.consume('k', rule)).toEqual({ allowed: false, retryAfter: 10 })
    expect((await storage.consume('other', rule)).allowed).toBe(true)
    expect(onError).toHaveBeenCalledWith(failure)
    clock = 10_000
    expect((await storage.consume('k', rule)).allowed).toBe(true)
  })

  it('leaves session checks unlimited and sets the default rule', () => {
    expect(AUTH_RATE_LIMIT).toMatchObject({ window: 60, max: 100 })
    expect(AUTH_RATE_LIMIT.customRules['/get-session']).toBe(false)
  })
})

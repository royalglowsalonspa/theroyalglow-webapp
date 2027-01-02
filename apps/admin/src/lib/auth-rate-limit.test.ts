// @vitest-environment node
/************************************************************
 * Module Name  : auth-rate-limit.test (admin)
 * Scope        : Authentication
 *
 * Description  : Better Auth's counters live in Upstash with one fixed window
 *                per rule, a Redis failure allows the request instead of
 *                failing sign-in, an unverified viewer-address header never
 *                reaches Better Auth, and the auth config reads only that
 *                header.
 *
 * Approach     : @upstash/ratelimit, @upstash/redis, better-auth and @rgss/db
 *                are mocked; no network or database.
 ************************************************************/

import { CLIENT_IP_HEADER, EDGE_SECRET_HEADER } from '@rgss/business'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  limit: vi.fn(),
  limiters: [] as unknown[],
  fixedWindow: vi.fn((max: number, window: string) => ({ max, window })),
}))

vi.mock('@upstash/redis', () => ({
  Redis: class {
    constructor(readonly options: unknown) {}
  },
}))
vi.mock('@upstash/ratelimit', () => {
  class Ratelimit {
    static fixedWindow = mocks.fixedWindow
    limit = mocks.limit
    constructor(options: unknown) {
      mocks.limiters.push(options)
    }
  }
  return { Ratelimit }
})
vi.mock('better-auth', () => ({ betterAuth: (options: unknown) => ({ options }) }))
vi.mock('better-auth/adapters/drizzle', () => ({ drizzleAdapter: () => ({}) }))
vi.mock('@rgss/db', () => ({ db: {} }))

import { createAuthRateLimitStorage, withTrustedClientIp } from './auth-rate-limit'

const secret = 'edge-secret-0123456789abcdefghijklmnopqrstuv'
const redisEnv = { UPSTASH_REDIS_REST_URL: 'https://redis.example', UPSTASH_REDIS_REST_TOKEN: 't' }

beforeEach(() => {
  mocks.limit.mockReset()
  mocks.limiters.length = 0
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('createAuthRateLimitStorage', () => {
  it('leaves Better Auth its own storage when Redis is not configured', () => {
    expect(createAuthRateLimitStorage('auth:admin', {})).toBeUndefined()
    expect(
      createAuthRateLimitStorage('auth:admin', { ...redisEnv, UPSTASH_REDIS_REST_TOKEN: ' ' }),
    ).toBeUndefined()
  })

  it('allows a request within the window and reports the wait once it is full', async () => {
    const storage = createAuthRateLimitStorage('auth:admin', redisEnv)
    mocks.limit.mockResolvedValueOnce({ success: true, reset: Date.now() + 10_000 })
    mocks.limit.mockResolvedValueOnce({ success: false, reset: Date.now() + 4_000 })

    await expect(storage?.consume('ip|/sign-in/social', { window: 10, max: 3 })).resolves.toEqual({
      allowed: true,
      retryAfter: null,
    })
    await expect(storage?.consume('ip|/sign-in/social', { window: 10, max: 3 })).resolves.toEqual({
      allowed: false,
      retryAfter: 4,
    })
    expect(mocks.limit).toHaveBeenCalledWith('ip|/sign-in/social')
  })

  it('keeps one fixed window per rule under its own prefix', async () => {
    const storage = createAuthRateLimitStorage('auth:admin', redisEnv)
    mocks.limit.mockResolvedValue({ success: true, reset: 0 })

    await storage?.consume('a', { window: 10, max: 3 })
    await storage?.consume('b', { window: 10, max: 3 })
    await storage?.consume('c', { window: 10, max: 100 })

    expect(mocks.fixedWindow.mock.calls).toEqual([
      [3, '10 s'],
      [100, '10 s'],
    ])
    expect(mocks.limiters).toEqual([
      expect.objectContaining({ prefix: 'auth:admin:10s:3', analytics: false }),
      expect.objectContaining({ prefix: 'auth:admin:10s:100' }),
    ])
  })

  it('allows the request when Redis fails, so an outage cannot block sign-in', async () => {
    const storage = createAuthRateLimitStorage('auth:admin', redisEnv)
    mocks.limit.mockRejectedValue(new Error('ECONNRESET'))

    await expect(storage?.consume('k', { window: 10, max: 3 })).resolves.toEqual({
      allowed: true,
      retryAfter: null,
    })
  })
})

describe('withTrustedClientIp', () => {
  const url = 'https://admin.theroyalglow.in/api/auth/sign-in/social'

  it('passes a verified request through untouched', () => {
    const req = new Request(url, {
      headers: { [CLIENT_IP_HEADER]: '203.0.113.7', [EDGE_SECRET_HEADER]: secret },
    })
    expect(withTrustedClientIp(req, secret)).toBe(req)
  })

  it('passes a request without an address header through untouched', () => {
    const req = new Request(url)
    expect(withTrustedClientIp(req, secret)).toBe(req)
  })

  it('removes an address the edge secret does not vouch for, keeping the rest', async () => {
    const req = new Request(url, {
      method: 'POST',
      headers: {
        [CLIENT_IP_HEADER]: '198.51.100.1',
        cookie: 'a=b',
        'content-type': 'application/json',
      },
      body: '{"provider":"google"}',
    })
    const cleaned = withTrustedClientIp(req, secret)

    expect(cleaned.headers.has(CLIENT_IP_HEADER)).toBe(false)
    expect(cleaned.headers.get('cookie')).toBe('a=b')
    expect(cleaned.method).toBe('POST')
    expect(cleaned.url).toBe(url)
    expect(await cleaned.text()).toBe('{"provider":"google"}')
  })

  it('removes every address when no edge secret is configured', () => {
    const req = new Request(url, {
      headers: { [CLIENT_IP_HEADER]: '203.0.113.7', [EDGE_SECRET_HEADER]: secret },
    })
    expect(withTrustedClientIp(req, undefined).headers.has(CLIENT_IP_HEADER)).toBe(false)
  })
})

// The first import loads Better Auth's plugins, which takes seconds on a cold run.
describe('auth-server rate-limit wiring', { timeout: 60_000 }, () => {
  async function loadOptions(env: Record<string, string>) {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
    vi.resetModules()
    const { auth } = await import('./auth-server')
    return (auth as unknown as { options: Record<string, unknown> }).options
  }

  it('reads the client IP only from the verified header', async () => {
    const options = await loadOptions({ UPSTASH_REDIS_REST_URL: '', UPSTASH_REDIS_REST_TOKEN: '' })
    expect(options.advanced).toMatchObject({ ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] } })
    // The middleware's session checks all come from the Lambda's own address.
    expect(options.rateLimit).toEqual({ customRules: { '/get-session': false } })
  })

  it('stores the counters in Redis when it is configured', async () => {
    const options = await loadOptions(redisEnv)
    expect(options.rateLimit).toEqual({
      customStorage: { consume: expect.any(Function) },
      customRules: { '/get-session': false },
    })
  })
})

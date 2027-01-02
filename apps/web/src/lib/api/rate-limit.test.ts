// @vitest-environment node
/************************************************************
 * Module Name  : api/rate-limit.test (web)
 * Scope        : API Infrastructure
 *
 * Description  : Public endpoints are limited per CloudFront-verified client.
 *                Two verified clients never share a budget, an IPv6 client is
 *                limited per /64, and callers without the edge secret share
 *                the conservative anonymous bucket. Runs on the in-memory
 *                window (no Upstash credentials).
 ************************************************************/

import { CLIENT_IP_HEADER, EDGE_SECRET_HEADER } from '@rgss/business'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const secret = 'edge-secret-0123456789abcdefghijklmnopqrstuv'

function request(headers: Record<string, string> = {}) {
  return new Request('https://theroyalglow.in/api/leads', { method: 'POST', headers })
}
const verified = (ip: string) => request({ [CLIENT_IP_HEADER]: ip, [EDGE_SECRET_HEADER]: secret })

async function loadModule() {
  vi.resetModules()
  return import('./rate-limit')
}

async function attempts(limit: () => Promise<void>, count: number) {
  const results: string[] = []
  for (let index = 0; index < count; index++) {
    results.push(
      await limit().then(
        () => 'ok',
        (error: { statusCode?: number }) => String(error.statusCode),
      ),
    )
  }
  return results
}

beforeEach(() => {
  vi.stubEnv('UPSTASH_REDIS_REST_URL', '')
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', '')
  vi.stubEnv('RGSS_EDGE_SECRET', secret)
})

afterEach(() => vi.unstubAllEnvs())

describe('getClientIp', () => {
  it('returns the verified address and ignores forwarded headers', async () => {
    const { getClientIp } = await loadModule()
    expect(getClientIp(verified('203.0.113.7'))).toBe('203.0.113.7')
    expect(getClientIp(request({ 'x-forwarded-for': '203.0.113.7' }))).toBe('unknown')
    expect(getClientIp(request({ [CLIENT_IP_HEADER]: '203.0.113.7' }))).toBe('unknown')
  })

  it('trusts nothing without a configured edge secret', async () => {
    vi.stubEnv('RGSS_EDGE_SECRET', '')
    const { getClientIp } = await loadModule()
    expect(getClientIp(verified('203.0.113.7'))).toBe('unknown')
  })
})

describe('enforceClientRateLimit', () => {
  it('gives each verified client its own budget of 10 a minute', async () => {
    const { enforceClientRateLimit } = await loadModule()
    const first = await attempts(() => enforceClientRateLimit('leads', verified('203.0.113.7')), 11)
    expect(first).toEqual([...Array(10).fill('ok'), '429'])
    const second = await attempts(
      () => enforceClientRateLimit('leads', verified('198.51.100.2')),
      1,
    )
    expect(second).toEqual(['ok'])
  })

  it('limits an IPv6 client per /64', async () => {
    const { enforceClientRateLimit } = await loadModule()
    let host = 0
    const rotating = () => enforceClientRateLimit('contact', verified(`2001:db8:aa:bb::${++host}`))
    expect(await attempts(rotating, 11)).toEqual([...Array(10).fill('ok'), '429'])
    expect(
      await attempts(() => enforceClientRateLimit('contact', verified('2001:db8:aa:bc::1')), 1),
    ).toEqual(['ok'])
  })

  it('puts unverified callers in one shared bucket of 5 a minute', async () => {
    const { enforceClientRateLimit } = await loadModule()
    const spoofed = (n: number) =>
      request({ [CLIENT_IP_HEADER]: `203.0.113.${n}`, 'x-forwarded-for': `203.0.113.${n}` })
    let n = 0
    expect(await attempts(() => enforceClientRateLimit('leads', spoofed(++n)), 6)).toEqual([
      ...Array(5).fill('ok'),
      '429',
    ])
    // A verified visitor is unaffected by the flood.
    expect(
      await attempts(() => enforceClientRateLimit('leads', verified('203.0.113.200')), 1),
    ).toEqual(['ok'])
  })

  it('keeps separate budgets per endpoint', async () => {
    const { enforceClientRateLimit } = await loadModule()
    const client = verified('203.0.113.7')
    await attempts(() => enforceClientRateLimit('leads', client), 10)
    expect(await attempts(() => enforceClientRateLimit('contact', client), 1)).toEqual(['ok'])
  })
})

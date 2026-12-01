import { EDGE_TOKEN_HEADER, VIEWER_ADDRESS_HEADER } from '@rgss/business'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getClientIp } from './rate-limit'

const token = 'f'.repeat(64)
const request = (headers: Record<string, string>) =>
  new Request('https://theroyalglow.in/api/leads', { method: 'POST', headers })

describe('getClientIp', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('keys a viewer the edge vouches for by address, IPv6 by its /64', () => {
    vi.stubEnv('EDGE_VIEWER_TOKEN', token)
    expect(
      getClientIp(request({ [VIEWER_ADDRESS_HEADER]: '203.0.113.7', [EDGE_TOKEN_HEADER]: token })),
    ).toBe('203.0.113.7')
    expect(
      getClientIp(
        request({ [VIEWER_ADDRESS_HEADER]: '2001:db8:0:1::5', [EDGE_TOKEN_HEADER]: token }),
      ),
    ).toBe('2001:db8:0:1::/64')
  })

  it('never trusts forwarding headers or an address without the edge token', () => {
    vi.stubEnv('EDGE_VIEWER_TOKEN', token)
    expect(
      getClientIp(request({ 'x-forwarded-for': '203.0.113.7', 'x-real-ip': '203.0.113.7' })),
    ).toBe('unknown')
    expect(
      getClientIp(
        request({ [VIEWER_ADDRESS_HEADER]: '203.0.113.7', [EDGE_TOKEN_HEADER]: 'e'.repeat(64) }),
      ),
    ).toBe('unknown')
    expect(getClientIp(request({ [VIEWER_ADDRESS_HEADER]: '203.0.113.7' }))).toBe('unknown')
    vi.stubEnv('EDGE_VIEWER_TOKEN', '')
    expect(
      getClientIp(request({ [VIEWER_ADDRESS_HEADER]: '203.0.113.7', [EDGE_TOKEN_HEADER]: token })),
    ).toBe('unknown')
  })
})

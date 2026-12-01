import { describe, expect, it } from 'vitest'
import {
  EDGE_TOKEN_HEADER,
  isViewerAddress,
  VIEWER_ADDRESS_HEADER,
  verifiedViewerAddress,
  viewerRateLimitKey,
  withVerifiedViewer,
} from './viewer-address'

const token = 'a'.repeat(64)
const edge = (address: string | null, sentToken: string | null = token) => {
  const headers = new Headers()
  if (address !== null) headers.set(VIEWER_ADDRESS_HEADER, address)
  if (sentToken !== null) headers.set(EDGE_TOKEN_HEADER, sentToken)
  return headers
}

describe('isViewerAddress', () => {
  it('accepts IPv4 and IPv6 addresses', () => {
    for (const address of [
      '203.0.113.7',
      '0.0.0.0',
      '255.255.255.255',
      '2001:db8::1',
      '2001:0db8:85a3:0000:0000:8a2e:0370:7334',
      '::1',
      '::ffff:203.0.113.7',
      'fe80::1:2:3:4',
    ]) {
      expect(isViewerAddress(address), address).toBe(true)
    }
  })

  it('refuses anything else', () => {
    for (const address of [
      '',
      'unknown',
      '256.1.1.1',
      '1.2.3',
      '01.2.3.4',
      '1.2.3.4, 5.6.7.8',
      '2001:db8::1::2',
      '2001:db8:1:2:3:4:5:6:7',
      '2001:db8:1:2:3:4:5:6::',
      '12345::1',
      '1.2.3.4::1',
      ' 203.0.113.7',
    ]) {
      expect(isViewerAddress(address), address).toBe(false)
    }
  })
})

describe('verifiedViewerAddress', () => {
  it('trusts the address only with the edge token', () => {
    expect(verifiedViewerAddress(edge('203.0.113.7'), token)).toBe('203.0.113.7')
    expect(verifiedViewerAddress(edge(' 2001:db8::1 '), token)).toBe('2001:db8::1')
  })

  it('refuses a missing, wrong or unset token, and a missing or malformed address', () => {
    expect(verifiedViewerAddress(edge('203.0.113.7', null), token)).toBeNull()
    expect(verifiedViewerAddress(edge('203.0.113.7', 'b'.repeat(64)), token)).toBeNull()
    expect(verifiedViewerAddress(edge('203.0.113.7', token.slice(1)), token)).toBeNull()
    expect(verifiedViewerAddress(edge('203.0.113.7', `${token}a`), token)).toBeNull()
    expect(verifiedViewerAddress(edge('203.0.113.7'), undefined)).toBeNull()
    expect(verifiedViewerAddress(edge('203.0.113.7', 'short'), 'short')).toBeNull()
    expect(verifiedViewerAddress(edge(null), token)).toBeNull()
    expect(verifiedViewerAddress(edge('198.51.100.1, 203.0.113.7'), token)).toBeNull()
  })
})

describe('viewerRateLimitKey', () => {
  it('keys IPv4 by address and IPv6 by its /64', () => {
    expect(viewerRateLimitKey('203.0.113.7')).toBe('203.0.113.7')
    expect(viewerRateLimitKey('2001:0DB8:0000:0001:aaaa::1')).toBe('2001:db8:0:1::/64')
    expect(viewerRateLimitKey('2001:db8:0:1:ffff:ffff:ffff:ffff')).toBe('2001:db8:0:1::/64')
    expect(viewerRateLimitKey('::ffff:203.0.113.7')).toBe('0:0:0:0::/64')
  })
})

describe('withVerifiedViewer', () => {
  const request = (headers: Headers) =>
    new Request('https://theroyalglow.in/api/auth/sign-in/social', {
      method: 'POST',
      headers,
      body: '{"provider":"google"}',
    })

  it('keeps a vouched address and drops the token', async () => {
    const settled = withVerifiedViewer(request(edge('203.0.113.7')), token)
    expect(settled.headers.get(VIEWER_ADDRESS_HEADER)).toBe('203.0.113.7')
    expect(settled.headers.has(EDGE_TOKEN_HEADER)).toBe(false)
    expect(await settled.text()).toBe('{"provider":"google"}')
  })

  it('drops an address the edge did not vouch for', () => {
    const forged = withVerifiedViewer(request(edge('198.51.100.1', 'b'.repeat(64))), token)
    expect(forged.headers.has(VIEWER_ADDRESS_HEADER)).toBe(false)
    expect(forged.headers.has(EDGE_TOKEN_HEADER)).toBe(false)
    const bare = withVerifiedViewer(request(edge('198.51.100.1', null)), token)
    expect(bare.headers.has(VIEWER_ADDRESS_HEADER)).toBe(false)
  })

  it('passes a request without edge headers through unchanged', () => {
    const plain = request(new Headers({ 'content-type': 'application/json' }))
    expect(withVerifiedViewer(plain, token)).toBe(plain)
  })
})

import { describe, expect, it } from 'vitest'
import {
  CLIENT_IP_HEADER,
  EDGE_SECRET_HEADER,
  edgeIdentityInjection,
  rateLimitSubject,
  trustedClientIp,
} from './client-ip'

const secret = 'edge-secret-0123456789abcdefghijklmnopqrstuv'

function headers(values: Record<string, string>) {
  return new Headers(values)
}

describe('edgeIdentityInjection', () => {
  // Runs the snippet the way CloudFront's viewer-request function does.
  function run(snippet: string, viewerHeaders: Record<string, { value: string }>) {
    const event = { viewer: { ip: '203.0.113.7' }, request: { headers: { ...viewerHeaders } } }
    new Function('event', snippet)(event)
    return event.request.headers
  }

  it('overwrites any viewer-supplied address and secret', () => {
    const result = run(edgeIdentityInjection(secret), {
      [CLIENT_IP_HEADER]: { value: '198.51.100.1' },
      [EDGE_SECRET_HEADER]: { value: 'guessed' },
      'x-forwarded-for': { value: '198.51.100.1' },
    })
    expect(result[CLIENT_IP_HEADER]).toEqual({ value: '203.0.113.7' })
    expect(result[EDGE_SECRET_HEADER]).toEqual({ value: secret })
    expect(result['x-forwarded-for']).toEqual({ value: '198.51.100.1' })
  })

  it.each(['', 'short', `${'a'.repeat(40)}"`, `${'a'.repeat(40)} `])(
    'refuses a secret it cannot embed safely (%j)',
    (bad) => {
      expect(() => edgeIdentityInjection(bad)).toThrow('at least 32 URL-safe characters')
    },
  )
})

describe('trustedClientIp', () => {
  it('returns the address of a request that carries the edge secret', () => {
    const request = headers({ [CLIENT_IP_HEADER]: '203.0.113.7', [EDGE_SECRET_HEADER]: secret })
    expect(trustedClientIp(request, secret)).toBe('203.0.113.7')
    expect(trustedClientIp(request, ` ${secret} `)).toBe('203.0.113.7')
  })

  it('accepts IPv6 addresses, compressed or embedding IPv4', () => {
    for (const address of ['2001:db8::1', '::1', '2001:db8:0:0:1:0:0:1', '::ffff:192.0.2.1']) {
      const request = headers({ [CLIENT_IP_HEADER]: address, [EDGE_SECRET_HEADER]: secret })
      expect(trustedClientIp(request, secret), address).toBe(address)
    }
  })

  it.each([
    ['a request without the secret', { [CLIENT_IP_HEADER]: '203.0.113.7' }],
    ['a wrong secret', { [CLIENT_IP_HEADER]: '203.0.113.7', [EDGE_SECRET_HEADER]: `${secret}x` }],
    [
      'a secret of the right length that differs',
      { [CLIENT_IP_HEADER]: '203.0.113.7', [EDGE_SECRET_HEADER]: `x${secret.slice(1)}` },
    ],
    ['a missing address', { [EDGE_SECRET_HEADER]: secret }],
    [
      'a list of addresses',
      { [CLIENT_IP_HEADER]: '203.0.113.7, 198.51.100.1', [EDGE_SECRET_HEADER]: secret },
    ],
    ['an invalid IPv4 address', { [CLIENT_IP_HEADER]: '256.1.1.1', [EDGE_SECRET_HEADER]: secret }],
    [
      'an invalid IPv6 address',
      { [CLIENT_IP_HEADER]: '2001:db8::1::2', [EDGE_SECRET_HEADER]: secret },
    ],
    ['a hostname', { [CLIENT_IP_HEADER]: 'localhost', [EDGE_SECRET_HEADER]: secret }],
  ])('ignores %s', (_case, values) => {
    expect(trustedClientIp(headers(values), secret)).toBeNull()
  })

  it('trusts nothing when no edge secret is configured', () => {
    const request = headers({ [CLIENT_IP_HEADER]: '203.0.113.7', [EDGE_SECRET_HEADER]: '' })
    expect(trustedClientIp(request, undefined)).toBeNull()
    expect(trustedClientIp(request, '')).toBeNull()
    expect(trustedClientIp(request, '   ')).toBeNull()
  })
})

describe('rateLimitSubject', () => {
  it('keeps an IPv4 address and reads an IPv4-mapped address as IPv4', () => {
    expect(rateLimitSubject('203.0.113.7')).toBe('203.0.113.7')
    expect(rateLimitSubject('::ffff:203.0.113.7')).toBe('203.0.113.7')
    expect(rateLimitSubject('::ffff:cb00:7107')).toBe('203.0.113.7')
  })

  it('collapses every address of one IPv6 /64 into a single subject', () => {
    const subject = rateLimitSubject('2001:db8:aa:bb::1')
    expect(subject).toBe('2001:db8:aa:bb::/64')
    for (const address of [
      '2001:0db8:00aa:00bb:ffff:ffff:ffff:ffff',
      '2001:DB8:AA:BB:1:2:3:4',
      '2001:db8:aa:bb::',
    ]) {
      expect(rateLimitSubject(address), address).toBe(subject)
    }
    expect(rateLimitSubject('2001:db8:aa:bc::1')).not.toBe(subject)
    expect(rateLimitSubject('1:2::3:4:5:6:7')).toBe('1:2:0:3::/64')
  })
})

/************************************************************
 * Author       : KATABATHUNI BOSE
 * Date         : Created - 01-12-2026 & Updated - 01-12-2026
 *
 * Project      : theroyalglow-webapp
 * Module Name  : security/client-ip
 * Scope        : Business Logic — trusted viewer identity
 *
 * Description  : The viewer IP the apps may trust, and the CloudFront code
 *                that supplies it. CloudFront's viewer-request function sets
 *                two headers on every request, replacing any value the viewer
 *                sent: the viewer's address, and an edge secret the origin
 *                also knows. The Lambda function URLs are public, so a request
 *                can skip CloudFront; without the matching secret its address
 *                header is ignored.
 *
 * Responsibilities :
 * - Build the CloudFront injection that overwrites both headers
 * - Return the viewer IP only for a request carrying the edge secret
 * - Collapse an IPv6 address to its /64 for per-client rate limits
 *
 * Features / Functionality :
 * - edgeIdentityInjection, trustedClientIp, rateLimitSubject
 *
 * Tech Stack   : TypeScript
 * Layer        : Business Logic
 *
 * Dependencies : none (sst.config.ts imports this file directly)
 *
 * Notes        : X-Forwarded-For is not usable: CloudFront appends to the
 *                value the viewer sent, so its first entry is the viewer's
 *                choice. Never fall back to it.
 ************************************************************/

/** The viewer address, set by CloudFront from `event.viewer.ip`. */
export const CLIENT_IP_HEADER = 'x-rgss-client-ip'
/** Proves the request passed through CloudFront's viewer-request function. */
export const EDGE_SECRET_HEADER = 'x-rgss-edge'

/**
 * CloudFront Functions code that sets both headers. Assigning replaces any
 * value the viewer sent, so neither header can be supplied from outside.
 */
export function edgeIdentityInjection(edgeSecret: string): string {
  if (!/^[A-Za-z0-9_-]{32,}$/.test(edgeSecret)) {
    throw new Error('The edge secret must be at least 32 URL-safe characters')
  }
  return [
    `event.request.headers[${JSON.stringify(CLIENT_IP_HEADER)}] = { value: event.viewer.ip };`,
    `event.request.headers[${JSON.stringify(EDGE_SECRET_HEADER)}] = { value: ${JSON.stringify(edgeSecret)} };`,
  ].join('\n')
}

// Compares in time independent of where the strings differ.
function sameSecret(presented: string, expected: string): boolean {
  let difference = presented.length ^ expected.length
  for (let index = 0; index < expected.length; index++) {
    difference |= (presented.charCodeAt(index) || 0) ^ expected.charCodeAt(index)
  }
  return difference === 0
}

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/
const HEXTET = /^[0-9a-f]{1,4}$/

// The eight 16-bit groups of an IPv6 address, or null for anything else. An
// embedded IPv4 tail (::ffff:192.0.2.1) counts as the last two groups.
function ipv6Groups(address: string): string[] | null {
  const halves = address.toLowerCase().split('::')
  if (halves.length > 2) return null
  const split = (part: string | undefined) => (part ? part.split(':') : [])
  const toGroups = (parts: string[], endsAddress: boolean): string[] | null => {
    const groups: string[] = []
    for (const [index, part] of parts.entries()) {
      if (endsAddress && index === parts.length - 1 && IPV4.test(part)) {
        const [a = 0, b = 0, c = 0, d = 0] = part.split('.').map(Number)
        groups.push(((a << 8) | b).toString(16), ((c << 8) | d).toString(16))
      } else if (HEXTET.test(part)) {
        groups.push(part)
      } else {
        return null
      }
    }
    return groups
  }
  const head = toGroups(split(halves[0]), halves.length === 1)
  const tail = halves.length === 2 ? toGroups(split(halves[1]), true) : []
  if (!head || !tail) return null
  const missing = 8 - head.length - tail.length
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null
  const filler = Array.from({ length: halves.length === 2 ? missing : 0 }, () => '0')
  return [...head, ...filler, ...tail].map((group) => group.replace(/^0+(?=.)/, ''))
}

function isIp(address: string): boolean {
  return IPV4.test(address) || (address.includes(':') && ipv6Groups(address) !== null)
}

/**
 * The viewer IP, or null when the request did not come through CloudFront
 * with the edge secret, or when no secret is configured (local development).
 */
export function trustedClientIp(headers: Headers, edgeSecret: string | undefined): string | null {
  const expected = edgeSecret?.trim()
  const presented = headers.get(EDGE_SECRET_HEADER)
  if (!expected || presented === null || !sameSecret(presented, expected)) return null
  const address = headers.get(CLIENT_IP_HEADER)?.trim() ?? ''
  return isIp(address) ? address : null
}

/**
 * The rate-limit subject for an address: an IPv4 address as is, an IPv6
 * address as its /64, because one IPv6 client controls a whole /64. An
 * IPv4-mapped IPv6 address is the IPv4 address it maps.
 */
export function rateLimitSubject(address: string): string {
  const groups = address.includes(':') ? ipv6Groups(address) : null
  if (!groups) return address
  if (groups.slice(0, 6).join(':') === '0:0:0:0:0:ffff') {
    const [high = 0, low = 0] = groups.slice(6).map((group) => Number.parseInt(group, 16))
    return [high >> 8, high & 255, low >> 8, low & 255].join('.')
  }
  return `${groups.slice(0, 4).join(':')}::/64`
}

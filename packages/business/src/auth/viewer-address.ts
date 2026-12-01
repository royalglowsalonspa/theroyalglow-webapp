/************************************************************
 * Project      : theroyalglow-webapp
 * Module Name  : business/auth/viewer-address
 * Scope        : Business Logic (pure)
 *
 * Description  : The viewer's address as CloudFront saw it, trusted only when
 *                the edge vouches for it (#191). CloudFront's viewer-request
 *                function (sst.config.ts) overwrites two headers on every
 *                request: VIEWER_ADDRESS_HEADER with `event.viewer.ip`, and
 *                EDGE_TOKEN_HEADER with a token derived from the auth secret.
 *                Overwriting, not appending, means a viewer can't supply either
 *                value; the token means a request sent straight to the Lambda
 *                origin, which skips CloudFront, can't either.
 *
 * Notes        : Pure — no I/O, no framework deps. Headers and Request are
 *                platform types.
 ************************************************************/

/** Header the edge overwrites with the viewer's address. */
export const VIEWER_ADDRESS_HEADER = 'x-rgss-viewer-ip'

/** Header the edge overwrites with the edge token. */
export const EDGE_TOKEN_HEADER = 'x-rgss-edge-token'

/** The label the edge token is derived under: hex HMAC-SHA256(auth secret, label). */
export const EDGE_TOKEN_LABEL = 'rgss/edge-viewer/v1'

/** Shortest edge token accepted; the derived token is 64 hex characters. */
const MIN_TOKEN_LENGTH = 32

type HeaderReader = { get(name: string): string | null }

const IPV4_OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)'
const IPV4 = new RegExp(`^${IPV4_OCTET}(?:\\.${IPV4_OCTET}){3}$`)

/** Equality that reads every character, so timing doesn't reveal a prefix. */
function sameToken(given: string, expected: string): boolean {
  let difference = given.length ^ expected.length
  for (let i = 0; i < expected.length; i += 1) {
    difference |= (given.charCodeAt(i) || 0) ^ expected.charCodeAt(i)
  }
  return difference === 0
}

/** The groups of one side of an IPv6 address, or null when one is malformed. */
function ipv6Groups(part: string, last: boolean): string[] | null {
  if (part === '') return []
  const groups = part.split(':')
  const parsed: string[] = []
  for (const [index, group] of groups.entries()) {
    if (group.includes('.')) {
      // An embedded IPv4 address is the final 32 bits (two groups).
      if (!last || index !== groups.length - 1 || !IPV4.test(group)) return null
      parsed.push('0', '0')
    } else if (/^[0-9a-f]{1,4}$/.test(group)) {
      parsed.push(Number.parseInt(group, 16).toString(16))
    } else {
      return null
    }
  }
  return parsed
}

/** The eight groups of an IPv6 address, or null when it isn't one. */
function parseIpv6(value: string): string[] | null {
  const lower = value.toLowerCase()
  if (lower.length > 45 || !/^[0-9a-f:.]+$/.test(lower)) return null
  const halves = lower.split('::')
  if (halves.length > 2) return null
  const [first = '', second] = halves
  const head = ipv6Groups(first, second === undefined)
  const tail = second === undefined ? [] : ipv6Groups(second, true)
  if (!head || !tail) return null
  if (second === undefined) return head.length === 8 ? head : null
  const missing = 8 - head.length - tail.length
  if (missing < 1) return null
  return [...head, ...Array<string>(missing).fill('0'), ...tail]
}

/** Whether `value` is an IPv4 or IPv6 address as CloudFront reports one. */
export function isViewerAddress(value: string): boolean {
  return IPV4.test(value) || parseIpv6(value) !== null
}

/**
 * The address the edge vouched for, as sent, or null: when the edge token is
 * unset or wrong, or the address isn't one.
 */
export function verifiedViewerAddress(
  headers: HeaderReader,
  edgeToken: string | undefined,
): string | null {
  if (!edgeToken || edgeToken.length < MIN_TOKEN_LENGTH) return null
  const token = headers.get(EDGE_TOKEN_HEADER)
  if (token === null || !sameToken(token, edgeToken)) return null
  const address = headers.get(VIEWER_ADDRESS_HEADER)?.trim()
  return address && isViewerAddress(address) ? address : null
}

/**
 * The rate-limit identity of a viewer address: an IPv4 address as is, an IPv6
 * address by its /64, since one subscriber holds a whole /64 (as Better Auth
 * keys it by default).
 */
export function viewerRateLimitKey(address: string): string {
  const groups = parseIpv6(address)
  return groups ? `${groups.slice(0, 4).join(':')}::/64` : address
}

/**
 * The request with the edge headers settled for code that reads the viewer
 * address itself (Better Auth): the address stays only when the edge vouches
 * for it, and the token never travels further.
 */
export function withVerifiedViewer(request: Request, edgeToken: string | undefined): Request {
  if (!request.headers.has(EDGE_TOKEN_HEADER) && !request.headers.has(VIEWER_ADDRESS_HEADER)) {
    return request
  }
  const address = verifiedViewerAddress(request.headers, edgeToken)
  const headers = new Headers(request.headers)
  headers.delete(EDGE_TOKEN_HEADER)
  if (address === null) headers.delete(VIEWER_ADDRESS_HEADER)
  else headers.set(VIEWER_ADDRESS_HEADER, address)
  return new Request(request, { headers })
}

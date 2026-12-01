// @vitest-environment node
/************************************************************
 * Module Name  : jobs/dispatch route.test
 * Scope        : API — Background Jobs (the hourly job dispatcher)
 *
 * Description  : POST /api/jobs/dispatch verifies the QStash signature before
 *                any work, publishes the hour's runs through the real QStash
 *                client (each one timed and deduplicated), pings the
 *                JOB_DISPATCHER heartbeat only after a complete dispatch and
 *                asks QStash to retry an incomplete one after a minute.
 *
 * Approach     : verify and heartbeat are mocked; the QStash HTTP API is a
 *                stubbed fetch; the clock is fixed at Tuesday 01/12 18:00 UTC.
 ************************************************************/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ verify: vi.fn(), heartbeat: vi.fn() }))

vi.mock('@/lib/jobs/verify', () => ({ verifyQStashSignature: mocks.verify }))
vi.mock('@/lib/jobs/heartbeat', () => ({ pingHeartbeat: mocks.heartbeat }))

import { POST } from './route'

const origin = 'https://admin.theroyalglow.in'
const provider = 'https://qstash-us-east-1.upstash.io'
const token = 'test-dispatch-token'
const tickAt = '2026-12-01T18:00:00.400Z'
const hourJobs = [
  'appointment-reminders',
  'nightly-sales-summary',
  'appointment-reminders',
  'appointment-reminders',
  'membership-auto-expire',
  'offer-auto-expire',
  'gems-auto-expire',
  'appointment-reminders',
  'service-drift-reconcile',
  'customer-stats-reconcile',
  'realtime-revocations',
]

function request(body = '') {
  return new Request(`${origin}/api/jobs/dispatch`, { method: 'POST', body })
}

type Published = { destination: string; headers: Headers; body: unknown }

function stubQStash(respond?: (destination: string) => Response | undefined) {
  const published: Published[] = []
  const transport = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input))
    if (url.origin !== provider || !url.pathname.startsWith('/v2/publish/')) {
      throw new Error('Unexpected provider operation')
    }
    const destination = decodeURI(url.pathname.slice('/v2/publish/'.length))
    published.push({ destination, headers: new Headers(init?.headers), body: init?.body })
    return (
      respond?.(destination) ??
      Response.json({ messageId: `msg_${published.length}`, url: destination })
    )
  })
  vi.stubGlobal('fetch', transport)
  return { transport, published }
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.verify.mockResolvedValue(true)
  vi.stubEnv('QSTASH_TOKEN', token)
  vi.stubEnv('QSTASH_URL', provider)
  vi.stubEnv('NEXT_PUBLIC_APP_URL', origin)
  vi.useFakeTimers({ now: new Date(tickAt), toFake: ['Date'] })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('POST /api/jobs/dispatch', () => {
  it('rejects an unverified request before publishing anything', async () => {
    mocks.verify.mockResolvedValue(false)
    const { transport } = stubQStash()

    const res = await POST(request())

    expect(res.status).toBe(401)
    expect(transport).not.toHaveBeenCalled()
    expect(mocks.heartbeat).not.toHaveBeenCalled()
  })

  it('verifies the raw body it was sent', async () => {
    stubQStash()

    await POST(request('{"probe":true}'))

    expect(mocks.verify).toHaveBeenCalledWith(expect.any(Request), '{"probe":true}')
  })

  it.each([
    { env: { QSTASH_TOKEN: '' }, missing: 'the QStash token' },
    { env: { NEXT_PUBLIC_APP_URL: '' }, missing: 'the admin origin' },
    { env: { NEXT_PUBLIC_APP_URL: `${origin}/api` }, missing: 'a bare admin origin' },
  ])('answers 503 without $missing and publishes nothing', async ({ env }) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
    const { transport } = stubQStash()

    const res = await POST(request())

    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('60')
    expect(transport).not.toHaveBeenCalled()
    expect(mocks.heartbeat).not.toHaveBeenCalled()
  })

  it('publishes each run of the hour at its minute, then pings the heartbeat', async () => {
    const { published } = stubQStash()

    const res = await POST(request())

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      success: true,
      window: { start: '2026-12-01T18:00:00.000Z', end: '2026-12-01T19:00:00.000Z' },
      runs: hourJobs.length,
      published: hourJobs.length,
      deduplicated: 0,
      failed: [],
    })
    expect(published.map(({ destination }) => destination).sort()).toEqual(
      hourJobs.map((job) => `${origin}/api/jobs/${job}`).sort(),
    )
    const reminderTimes = published
      .filter(({ destination }) => destination.endsWith('/appointment-reminders'))
      .map(({ headers }) =>
        new Date(Number(headers.get('Upstash-Not-Before')) * 1000).toISOString(),
      )
      .sort()
    expect(reminderTimes).toEqual([
      '2026-12-01T18:00:00.000Z',
      '2026-12-01T18:15:00.000Z',
      '2026-12-01T18:30:00.000Z',
      '2026-12-01T18:45:00.000Z',
    ])
    for (const { destination, headers, body } of published) {
      const job = destination.slice(`${origin}/api/jobs/`.length)
      const notBefore = headers.get('Upstash-Not-Before')
      expect(headers.get('Authorization')).toBe(`Bearer ${token}`)
      expect(headers.get('Upstash-Method')).toBe('POST')
      expect(headers.get('Upstash-Deduplication-Id')).toMatch(
        new RegExp(`^rgss-${job}-${notBefore}-[0-9a-f]{12}$`),
      )
      expect(body).toBeUndefined()
    }
    expect(mocks.heartbeat).toHaveBeenCalledWith('JOB_DISPATCHER')
  })

  it('republishes the same runs under the same IDs when QStash retries the tick', async () => {
    const first = stubQStash()
    await POST(request())
    vi.setSystemTime(new Date('2026-12-01T18:01:00Z'))
    const retry = stubQStash((destination) =>
      Response.json(
        { messageId: 'msg_existing', url: destination, deduplicated: true },
        { status: 202 },
      ),
    )

    const res = await POST(request())

    const ids = ({ published }: { published: Published[] }) =>
      published.map(({ headers }) => headers.get('Upstash-Deduplication-Id')).sort()
    expect(ids(retry)).toEqual(ids(first))
    expect(await res.json()).toMatchObject({ published: 0, deduplicated: hourJobs.length })
  })

  it('answers 500 with Retry-After and no heartbeat when a run was not published', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { published } = stubQStash((destination) =>
      destination.endsWith('/gems-auto-expire')
        ? Response.json({ error: 'temporarily unavailable' }, { status: 500 })
        : undefined,
    )

    const res = await POST(request())

    expect(res.status).toBe(500)
    expect(res.headers.get('Retry-After')).toBe('60')
    expect(await res.text()).toBe('Dispatch incomplete')
    expect(published).toHaveLength(hourJobs.length)
    expect(mocks.heartbeat).not.toHaveBeenCalled()
  })
})

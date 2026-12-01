import type { Schedule } from '@upstash/qstash'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { dispatchWindow, planDispatch, runDeduplicationId } from '../src/lib/jobs/dispatch'
import { JOB_DISPATCHER, JOB_SCHEDULES, type JobSchedule } from '../src/lib/jobs/schedules'
import { registerSchedules } from './register-schedules'

const appUrl = 'https://admin.theroyalglow.in'
const provider = 'https://qstash-us-east-1.upstash.io'
const env = { token: 'test-schedule-token', appUrl, provider }
// Tuesday 01/12 18:20 UTC: the rest of the hour holds the nightly maintenance runs.
const now = () => new Date('2026-12-01T18:20:00Z')
const dispatcher = `${appUrl}${JOB_DISPATCHER.path}`
const roster = 'invoice-staff-roster'
// The ten per-job schedules production registered before the dispatcher.
const registeredDirectly = [
  'appointment-reminders',
  'membership-expiry',
  'lead-followups',
  'daily-sales-report',
  'weekly-report',
  'gems-expiry-reminder',
  'nightly-sales-summary',
  'membership-auto-expire',
  'service-drift-reconcile',
  'realtime-revocations',
]

function job(key: string): JobSchedule {
  const found = [JOB_DISPATCHER, ...JOB_SCHEDULES].find((candidate) => candidate.key === key)
  if (!found) throw new Error('Unknown fixture job')
  return found
}

function schedule(key: string, patch: Partial<Schedule> = {}): Schedule {
  const { cron, path } = job(key)
  return {
    scheduleId: `existing-${key}`,
    cron,
    createdAt: 0,
    destination: `${appUrl}${path}`,
    method: 'POST',
    retries: 3,
    isPaused: false,
    ...patch,
  }
}

type Call = { origin: string; method: string; path: string; headers: Headers }

/**
 * QStash calls land in `calls`. Requests to the admin origin are the route
 * check: the deployed POST-only dispatcher route answers a GET with 405.
 */
function stubProvider(
  schedules: Schedule[],
  respond?: (call: Call) => Response | undefined,
  route: () => Response = () => new Response('Method Not Allowed', { status: 405 }),
) {
  const calls: Call[] = []
  const routeChecks: string[] = []
  const transport = vi.fn<typeof fetch>(async (input, options) => {
    const url = new URL(String(input))
    if (url.origin === appUrl) {
      routeChecks.push(`${options?.method} ${url.pathname}`)
      return route()
    }
    const call = {
      origin: url.origin,
      method: options?.method ?? 'GET',
      path: decodeURI(url.pathname),
      headers: new Headers(options?.headers),
    }
    calls.push(call)
    const custom = respond?.(call)
    if (custom) return custom
    if (call.method === 'GET' && call.path === '/v2/schedules') return Response.json(schedules)
    if (call.method === 'DELETE') return new Response(null, { status: 200 })
    if (call.method === 'POST' && call.path.startsWith('/v2/schedules/')) {
      return Response.json({ scheduleId: call.headers.get('Upstash-Schedule-Id') })
    }
    if (call.method === 'POST' && call.path.startsWith('/v2/publish/')) {
      return Response.json({ messageId: `msg_${calls.length}`, url: call.path.slice(12) })
    }
    throw new Error('Unexpected provider operation')
  })
  vi.stubGlobal('fetch', transport)
  return { transport, calls, routeChecks }
}

const summary = ({ method, path }: Call) =>
  method === 'DELETE' ? `DELETE ${path.slice('/v2/schedules/'.length)}` : `${method} ${path}`
const publishes = (calls: Call[]) =>
  calls
    .filter(({ path }) => path.startsWith('/v2/publish/'))
    .map(({ path, headers }) => ({
      destination: path.slice('/v2/publish/'.length),
      notBefore: headers.get('Upstash-Not-Before'),
      deduplicationId: headers.get('Upstash-Deduplication-Id'),
    }))

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('previews the dispatcher and the per-job schedules it replaces without changes', async () => {
  const { calls, routeChecks } = stubProvider([
    ...registeredDirectly.map((key) => schedule(key)),
    schedule('settlement-close', { isPaused: true }),
    schedule(roster),
  ])
  const report = vi.fn()

  await registerSchedules(['--dry'], env, report, now)

  expect(calls.map(summary)).toEqual(['GET /v2/schedules'])
  expect(routeChecks).toEqual([`GET ${JOB_DISPATCHER.path}`])
  const lines = report.mock.calls.flat()
  expect(lines[0]).toBe(`Dry run for ${appUrl}`)
  expect(lines[1]).toBe(`job-dispatcher 0 * * * * ${dispatcher} create`)
  expect(lines).toContain(
    `appointment-reminders */15 * * * * ${appUrl}/api/jobs/appointment-reminders delete`,
  )
  expect(lines).toContain(
    `settlement-close 0 19 * * * ${appUrl}/api/jobs/settlement-close delete (paused)`,
  )
  expect(lines.filter((line) => line.endsWith('delete') || line.endsWith('(paused)'))).toHaveLength(
    11,
  )
  expect(lines.join('\n')).not.toContain(roster)
  expect(lines.at(-1)).toBe(
    'The runs of 10 replaced jobs due before the next hourly tick are published once',
  )
})

it.each([roster, 'invoice-outbox'])('registers the opt-in %s only when named', async (jobKey) => {
  stubProvider([schedule('appointment-reminders')])

  const full = vi.fn()
  await registerSchedules(['--dry'], env, full, now)
  expect(full.mock.calls.flat().join('\n')).not.toContain(jobKey)

  const scoped = vi.fn()
  await registerSchedules(['--dry', '--jobs', jobKey], env, scoped, now)
  expect(scoped.mock.calls.flat()).toEqual([
    `Dry run for ${appUrl}`,
    `${jobKey} */15 * * * * ${appUrl}/api/jobs/${jobKey} create`,
  ])
})

it.each([
  { args: ['--jobs', 'settlement-close'], error: 'job-dispatcher runs settlement-close' },
  {
    args: ['--jobs', `job-dispatcher,${roster},nightly-sales-summary`],
    error: 'select job-dispatcher',
  },
  { args: ['--jobs', 'unknown-job'], error: 'unique canonical job keys' },
  { args: ['--jobs', `${roster},${roster}`], error: 'unique canonical job keys' },
  { args: ['--jobs', `${roster},`], error: 'unique canonical job keys' },
  { args: ['--jobs', roster, '--jobs', 'job-dispatcher'], error: 'unique canonical job keys' },
  { args: ['--all'], error: 'Use register-schedules' },
])('rejects $args before contacting QStash', async ({ args, error }) => {
  const { transport } = stubProvider([])
  await expect(registerSchedules(args, env, vi.fn(), now)).rejects.toThrow(error)
  expect(transport).not.toHaveBeenCalled()
})

it('replaces the per-job schedules at the Free plan limit without skipping a run', async () => {
  let refused = false
  const { calls } = stubProvider(
    registeredDirectly.map((key) => schedule(key)),
    ({ method, path }) => {
      if (method !== 'POST' || path !== `/v2/schedules/${dispatcher}` || refused) return undefined
      refused = true
      return new Response('{"error":"max active schedules reached"}', { status: 412 })
    },
  )
  const report = vi.fn()

  await registerSchedules(['--jobs', 'job-dispatcher'], env, report, now)

  const [, refusedCreate, freed, created, ...rest] = calls.map(summary)
  expect([refusedCreate, freed, created]).toEqual([
    `POST /v2/schedules/${dispatcher}`,
    'DELETE existing-appointment-reminders',
    `POST /v2/schedules/${dispatcher}`,
  ])
  const create = calls.filter(({ path }) => path === `/v2/schedules/${dispatcher}`).at(-1)
  expect(create?.headers.get('Upstash-Cron')).toBe('0 * * * *')
  expect(create?.headers.get('Upstash-Method')).toBe('POST')
  expect(create?.headers.get('Upstash-Schedule-Id')).toMatch(/^rgss-[a-f0-9]{32}$/)
  expect(rest.filter((line) => line.startsWith('DELETE')).sort()).toEqual(
    registeredDirectly
      .filter((key) => key !== 'appointment-reminders')
      .map((key) => `DELETE existing-${key}`)
      .sort(),
  )
  // Every deletion precedes the runs published for the rest of the hour.
  expect(rest.findLastIndex((line) => line.startsWith('DELETE'))).toBeLessThan(
    rest.findIndex((line) => line.startsWith('POST /v2/publish/')),
  )
  const bridged = publishes(calls)
  expect(
    bridged
      .map(({ destination, notBefore }) => {
        const time = new Date(Number(notBefore) * 1000).toISOString().slice(11, 16)
        return `${time} ${destination.slice(`${appUrl}/api/jobs/`.length)}`
      })
      .sort(),
  ).toEqual([
    '18:30 appointment-reminders',
    '18:30 membership-auto-expire',
    '18:45 appointment-reminders',
    '18:45 service-drift-reconcile',
    '18:55 realtime-revocations',
  ])
  // The bridge uses the IDs the dispatcher's own tick would, so an overlap is dropped.
  const tickIds = planDispatch(dispatchWindow(now())).map((run) =>
    runDeduplicationId(`${appUrl}${run.job.path}`, run),
  )
  for (const { deduplicationId } of bridged) expect(tickIds).toContain(deduplicationId)
  expect(report).toHaveBeenCalledWith('5 runs due before 2026-12-01T19:00:00.000Z published')
})

it('deletes a leftover per-job schedule without republishing an hour the dispatcher covered', async () => {
  const { calls } = stubProvider([
    schedule('job-dispatcher', { lastScheduleTime: Date.parse('2026-12-01T18:00:00.300Z') }),
    schedule('appointment-reminders'),
  ])

  await registerSchedules(['--jobs', 'job-dispatcher'], env, vi.fn(), now)

  expect(calls.map(summary)).toEqual(['GET /v2/schedules', 'DELETE existing-appointment-reminders'])
})

it('publishes the rest of the hour for a dispatcher that has not ticked yet', async () => {
  const { calls } = stubProvider([
    schedule('job-dispatcher'),
    schedule('appointment-reminders'),
    schedule('nightly-sales-summary', { isPaused: true }),
  ])

  await registerSchedules(['--jobs', 'job-dispatcher'], env, vi.fn(), now)

  expect(calls.map(summary).slice(0, 3)).toEqual([
    'GET /v2/schedules',
    'DELETE existing-appointment-reminders',
    'DELETE existing-nightly-sales-summary',
  ])
  // A paused schedule was not running, so nothing is published in its place.
  expect(publishes(calls).map(({ destination }) => destination)).toEqual([
    `${appUrl}/api/jobs/appointment-reminders`,
    `${appUrl}/api/jobs/appointment-reminders`,
  ])
})

it('creates a named opt-in job after the per-job schedules are deleted', async () => {
  // The lead follow-ups run at 05:30 UTC, so nothing of theirs is due this hour.
  const { calls } = stubProvider([schedule('lead-followups')])

  await registerSchedules(['--jobs', `job-dispatcher,${roster}`], env, vi.fn(), now)

  expect(calls.map(summary)).toEqual([
    'GET /v2/schedules',
    `POST /v2/schedules/${dispatcher}`,
    'DELETE existing-lead-followups',
    `POST /v2/schedules/${appUrl}/api/jobs/${roster}`,
  ])
})

it('keeps going past a failed deletion and reports it', async () => {
  const { calls } = stubProvider(
    [schedule('appointment-reminders'), schedule('lead-followups')],
    ({ method, path }) =>
      method === 'DELETE' && path.endsWith('existing-lead-followups')
        ? new Response('{"error":"try again"}', { status: 500 })
        : undefined,
  )
  const report = vi.fn()

  await expect(registerSchedules(['--jobs', 'job-dispatcher'], env, report, now)).rejects.toThrow(
    'Some changes did not complete',
  )

  expect(report).toHaveBeenCalledWith('lead-followups existing-lead-followups was not deleted')
  expect(publishes(calls)).toHaveLength(2)
})

it('stops before deleting anything when QStash refuses the dispatcher for another reason', async () => {
  const { calls } = stubProvider([schedule('appointment-reminders')], ({ method, path }) =>
    method === 'POST' && path.startsWith('/v2/schedules/')
      ? new Response('{"error":"invalid destination"}', { status: 400 })
      : undefined,
  )

  await expect(registerSchedules(['--jobs', 'job-dispatcher'], env, vi.fn(), now)).rejects.toThrow()

  expect(calls.map(summary)).toEqual(['GET /v2/schedules', `POST /v2/schedules/${dispatcher}`])
})

it.each([
  { conflict: [schedule('job-dispatcher', { isPaused: true })], reason: 'paused schedule' },
  {
    conflict: [
      schedule('job-dispatcher'),
      schedule('job-dispatcher', { scheduleId: 'other-id', destination: `${dispatcher}/?extra=1` }),
    ],
    reason: 'duplicate schedules',
  },
  {
    conflict: [schedule('job-dispatcher', { cron: '*/30 * * * *' })],
    reason: 'existing schedule differs',
  },
])('rejects a $reason before changing anything', async ({ conflict, reason }) => {
  const { calls } = stubProvider([...conflict, schedule('appointment-reminders')])
  const report = vi.fn()

  await expect(
    registerSchedules(['--jobs', `job-dispatcher,${roster}`], env, report, now),
  ).rejects.toThrow('Resolve the blocked schedules')

  expect(calls.map(summary)).toEqual(['GET /v2/schedules'])
  expect(report).toHaveBeenCalledWith(expect.stringContaining(reason))
})

it.each([
  { route: () => new Response('Not Found', { status: 404 }), problem: 'answers HTTP 404' },
  {
    route: () => {
      throw new TypeError('fetch failed')
    },
    problem: 'did not answer',
  },
])(
  'refuses to register the dispatcher before its route is deployed ($problem)',
  async ({ route, problem }) => {
    const { calls, routeChecks } = stubProvider(
      [schedule('appointment-reminders')],
      undefined,
      route,
    )
    const report = vi.fn()

    await expect(registerSchedules(['--dry'], env, report, now)).rejects.toThrow(
      'Deploy the admin app with /api/jobs/dispatch',
    )
    await expect(registerSchedules(['--jobs', 'job-dispatcher'], env, report, now)).rejects.toThrow(
      'Deploy the admin app with /api/jobs/dispatch',
    )

    expect(report).toHaveBeenCalledWith(`${dispatcher} ${problem}`)
    expect(routeChecks).toEqual([`GET ${JOB_DISPATCHER.path}`, `GET ${JOB_DISPATCHER.path}`])
    expect(calls.map(summary)).toEqual(['GET /v2/schedules', 'GET /v2/schedules'])
  },
)

it('registers an opt-in job without checking the dispatcher route', async () => {
  const { calls, routeChecks } = stubProvider(
    [],
    undefined,
    () => new Response(null, { status: 404 }),
  )

  await registerSchedules(['--jobs', roster], env, vi.fn(), now)

  expect(routeChecks).toEqual([])
  expect(calls.map(summary)).toEqual([
    'GET /v2/schedules',
    `POST /v2/schedules/${appUrl}/api/jobs/${roster}`,
  ])
})

it('updates a differing dispatcher in place on a full apply and uses the default provider', async () => {
  const { calls } = stubProvider([
    schedule('job-dispatcher', {
      cron: '*/30 * * * *',
      lastScheduleTime: Date.parse('2026-12-01T18:00:00.300Z'),
    }),
  ])

  await registerSchedules([], { ...env, provider: '' }, vi.fn(), now)

  expect(calls.map(summary)).toEqual(['GET /v2/schedules', `POST /v2/schedules/${dispatcher}`])
  expect(calls.map(({ origin }) => origin)).toEqual([
    'https://qstash.upstash.io',
    'https://qstash.upstash.io',
  ])
  expect(calls[1]?.headers.get('Upstash-Schedule-Id')).toBe('existing-job-dispatcher')
  expect(calls[1]?.headers.get('Upstash-Cron')).toBe('0 * * * *')
})

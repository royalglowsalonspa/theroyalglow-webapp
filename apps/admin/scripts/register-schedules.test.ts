import type { Schedule } from '@upstash/qstash'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { JOB_DISPATCHER, JOB_SCHEDULES, type JobSchedule } from '../src/lib/jobs/schedules'
import { registerSchedules } from './register-schedules'

const appUrl = 'https://admin.fixture.example.com'
const prod = 'https://admin.theroyalglow.in'
const provider = 'https://qstash-us-east-1.upstash.io'
const env = { token: 'test-schedule-token', appUrl, provider }
const prodEnv = { ...env, appUrl: prod }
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
    if (url.origin === appUrl || url.origin === prod) {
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
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('previews the dispatcher without writing or replacing existing schedules', async () => {
  const { calls, routeChecks } = stubProvider(registeredDirectly.map((key) => schedule(key)))
  const report = vi.fn()
  await registerSchedules(['--dry'], env, report)
  expect(calls.map(summary)).toEqual(['GET /v2/schedules'])
  expect(routeChecks).toEqual([`GET ${JOB_DISPATCHER.path}`])
  expect(report).toHaveBeenCalledWith('Existing job schedules keep their destinations')
})

it.each([roster, 'invoice-outbox'])('registers the opt-in %s only when named', async (jobKey) => {
  stubProvider([schedule('appointment-reminders')])

  const full = vi.fn()
  await registerSchedules(['--dry'], env, full)
  expect(full.mock.calls.flat().join('\n')).not.toContain(jobKey)

  const scoped = vi.fn()
  await registerSchedules(['--dry', '--jobs', jobKey], env, scoped)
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
  await expect(registerSchedules(args, env, vi.fn())).rejects.toThrow(error)
  expect(transport).not.toHaveBeenCalled()
})

it('keeps all existing schedules if the provider rejects a new dispatcher at capacity', async () => {
  const existing = registeredDirectly.map((key) => schedule(key))
  const { calls } = stubProvider(existing, ({ method }) =>
    method === 'POST' ? Response.json({ error: 'capacity reached' }, { status: 412 }) : undefined,
  )
  await expect(registerSchedules(['--jobs', 'job-dispatcher'], env, vi.fn())).rejects.toThrow(
    'QStash schedule capacity reached',
  )
  expect(calls.map(summary)).toEqual(['GET /v2/schedules', `POST /v2/schedules/${dispatcher}`])
})

it('adds the dispatcher without modifying legacy schedules', async () => {
  const { calls } = stubProvider(registeredDirectly.map((key) => schedule(key)))
  await registerSchedules(['--jobs', 'job-dispatcher'], env, vi.fn())
  expect(calls.map(summary)).toEqual(['GET /v2/schedules', `POST /v2/schedules/${dispatcher}`])
})

const groupName = 'rgss-production-quarter-hour-jobs'
const groupJobs = ['appointment-reminders', 'invoice-staff-roster', 'invoice-outbox']
const groupSchedule = schedule('appointment-reminders', { destination: groupName })
const endpoints = groupJobs.map((name) => ({ name, url: `${prod}/api/jobs/${name}` }))

const handoffArgs = ['--jobs', 'job-dispatcher', '--reuse-slot', 'lead-followups']
const handoffTime = Date.parse('2027-01-02T06:14:00Z')
const nextFollowup = Date.parse('2027-01-03T05:30:00Z')
function productionInventory(
  leadHeaders: NonNullable<Schedule['header']> | null = {
    'Content-Type': ['application/json'],
  },
) {
  return [
    groupSchedule,
    ...registeredDirectly.slice(1).map((key) =>
      schedule(key, {
        destination: `${prod}/api/jobs/${key}`,
        ...(key === 'lead-followups'
          ? {
              ...(leadHeaders === null ? {} : { header: leadHeaders }),
              nextScheduleTime: nextFollowup,
            }
          : {}),
      }),
    ),
  ]
}

function productionGroup({ path }: Call) {
  if (path === `/v2/topics/${groupName}`) return Response.json({ name: groupName, endpoints })
}

const legacyLeadHeaders = [
  { header: { 'Content-Type': ['application/json'] } },
  { header: { 'content-type': ['Application/JSON'] } },
  { header: {} },
  { header: null },
] satisfies { header: NonNullable<Schedule['header']> | null }[]

it.each(legacyLeadHeaders)(
  'previews and transfers just the lead slot at capacity with headers %o',
  async ({ header }) => {
    vi.spyOn(Date, 'now').mockReturnValue(handoffTime)
    const { calls } = stubProvider(productionInventory(header), productionGroup)
    const report = vi.fn()
    await registerSchedules(['--dry', ...handoffArgs], prodEnv, report)
    expect(calls.every(({ method }) => method === 'GET')).toBe(true)
    expect(report).toHaveBeenCalledWith(
      expect.stringContaining('Reuse the lead-followups schedule ID'),
    )
    await registerSchedules(handoffArgs, prodEnv, report)
    const writes = calls.filter(({ method }) => method !== 'GET')
    expect(writes.map(summary)).toEqual([`POST /v2/schedules/${prod}${JOB_DISPATCHER.path}`])
    expect(writes[0]?.headers.get('Upstash-Schedule-Id')).toBe('existing-lead-followups')
    expect(writes[0]?.headers.get('Upstash-Cron')).toBe(JOB_DISPATCHER.cron)
    expect(report).toHaveBeenCalledWith('job-dispatcher updated')
  },
)

it('keeps an already transferred dispatcher when retrying after a lost response', async () => {
  const inventory = productionInventory().filter(
    ({ destination }) => !destination.endsWith('/lead-followups'),
  )
  inventory.push(
    schedule('job-dispatcher', {
      destination: `${prod}${JOB_DISPATCHER.path}`,
      scheduleId: 'existing-lead-followups',
    }),
  )
  const { calls } = stubProvider(inventory, productionGroup)
  await registerSchedules(handoffArgs, prodEnv, vi.fn())
  expect(calls.every(({ method }) => method === 'GET')).toBe(true)
})

it.each([
  { isPaused: true },
  { cron: '* * * * *' },
  { nextScheduleTime: 0 },
  { nextScheduleTime: Date.parse('2027-01-02T06:30:00Z') },
  { callback: 'https://example.com/callback' },
  { body: 'custom payload' },
  { bodyBase64: 'Y3VzdG9tIHBheWxvYWQ=' },
  { header: { 'Content-Type': ['text/plain'] } },
  { header: { 'Content-Type': ['application/json', 'text/plain'] } },
  { header: { 'Content-Type': ['application/json'], 'X-Custom': ['fixture'] } },
  { header: { 'Content-Type': ['application/json'], 'content-type': ['application/json'] } },
  { header: { 'Content-Type': ['application/json'] }, body: '{}' },
])('blocks a handoff with an unsafe lead schedule %o', async (changes) => {
  vi.spyOn(Date, 'now').mockReturnValue(handoffTime)
  const inventory = productionInventory()
  const lead = inventory.find(({ destination }) => destination.endsWith('/lead-followups'))
  if (!lead) throw new Error('Expected the lead schedule')
  Object.assign(lead, changes)
  const { calls } = stubProvider(inventory, productionGroup)
  await expect(registerSchedules(handoffArgs, prodEnv, vi.fn())).rejects.toThrow()
  expect(calls.every(({ method }) => method === 'GET')).toBe(true)
})

it('rechecks ownership immediately before the handoff and blocks a changed inventory', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(handoffTime)
  const inventory = productionInventory()
  let reads = 0
  const { calls } = stubProvider(inventory, (call) => {
    if (call.path === '/v2/schedules' && ++reads === 2) {
      return Response.json([
        ...inventory,
        schedule('job-dispatcher', {
          destination: `${prod}${JOB_DISPATCHER.path}`,
        }),
      ])
    }
    return productionGroup(call)
  })
  await expect(registerSchedules(handoffArgs, prodEnv, vi.fn())).rejects.toThrow(
    'inventory changed',
  )
  expect(calls.every(({ method }) => method === 'GET')).toBe(true)
})

it('blocks a handoff near the hourly boundary', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-01-02T06:58:00Z'))
  const { calls } = stubProvider(productionInventory(), productionGroup)
  await expect(registerSchedules(handoffArgs, prodEnv, vi.fn())).rejects.toThrow('five minutes')
  expect(calls.every(({ method }) => method === 'GET')).toBe(true)
})

it.each([
  { args: handoffArgs, target: env },
  { args: [...handoffArgs, '--reuse-slot', 'lead-followups'], target: prodEnv },
  { args: ['--jobs', 'job-dispatcher', '--reuse-slot', 'invoice-outbox'], target: prodEnv },
  {
    args: ['--jobs', 'job-dispatcher,invoice-outbox', '--reuse-slot', 'lead-followups'],
    target: prodEnv,
  },
])(
  'refuses an unscoped or non-production handoff before contacting QStash',
  async ({ args, target }) => {
    const { transport } = stubProvider([])
    await expect(registerSchedules(args, target, vi.fn())).rejects.toThrow()
    expect(transport).not.toHaveBeenCalled()
  },
)

it('preserves the actual production group when registering the dispatcher and its members', async () => {
  const { calls } = stubProvider([groupSchedule], ({ path }) =>
    path === `/v2/topics/${groupName}` ? Response.json({ name: groupName, endpoints }) : undefined,
  )
  const report = vi.fn()
  await registerSchedules(['--jobs', 'job-dispatcher'], prodEnv, report)
  expect(calls.map(summary)).toEqual([
    'GET /v2/schedules',
    `GET /v2/topics/${groupName}`,
    `POST /v2/schedules/${prod}${JOB_DISPATCHER.path}`,
  ])
  for (const key of groupJobs)
    expect(report).toHaveBeenCalledWith(expect.stringContaining(`/api/jobs/${key} keep`))
})

it.each(['missing', 'drifted', 'duplicated'])(
  'blocks writes for a %s production group',
  async (state) => {
    const current = state === 'missing' ? [] : [groupSchedule]
    if (state === 'duplicated')
      current.push(schedule('invoice-outbox', { destination: `${prod}/api/jobs/invoice-outbox` }))
    const { calls } = stubProvider(current, ({ path }) =>
      path === `/v2/topics/${groupName}`
        ? Response.json({
            name: groupName,
            endpoints: state === 'drifted' ? endpoints.slice(0, 2) : endpoints,
          })
        : undefined,
    )
    await expect(registerSchedules(['--jobs', 'job-dispatcher'], prodEnv, vi.fn())).rejects.toThrow(
      'Resolve the blocked schedules',
    )
    expect(calls.every(({ method }) => method === 'GET')).toBe(true)
  },
)

it('stops before deleting anything when QStash refuses the dispatcher for another reason', async () => {
  const { calls } = stubProvider([schedule('appointment-reminders')], ({ method, path }) =>
    method === 'POST' && path.startsWith('/v2/schedules/')
      ? new Response('{"error":"invalid destination"}', { status: 400 })
      : undefined,
  )

  await expect(registerSchedules(['--jobs', 'job-dispatcher'], env, vi.fn())).rejects.toThrow()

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
    registerSchedules(['--jobs', `job-dispatcher,${roster}`], env, report),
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

    await expect(registerSchedules(['--dry'], env, report)).rejects.toThrow(
      'Deploy the admin app with /api/jobs/dispatch',
    )
    await expect(registerSchedules(['--jobs', 'job-dispatcher'], env, report)).rejects.toThrow(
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

  await registerSchedules(['--jobs', roster], env, vi.fn())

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

  await registerSchedules([], { ...env, provider: '' }, vi.fn())

  expect(calls.map(summary)).toEqual(['GET /v2/schedules', `POST /v2/schedules/${dispatcher}`])
  expect(calls.map(({ origin }) => origin)).toEqual([
    'https://qstash.upstash.io',
    'https://qstash.upstash.io',
  ])
  expect(calls[1]?.headers.get('Upstash-Schedule-Id')).toBe('existing-job-dispatcher')
  expect(calls[1]?.headers.get('Upstash-Cron')).toBe('0 * * * *')
})

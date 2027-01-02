/************************************************************
 * Author       : KATABATHUNI BOSE
 * Date         : Created - 21-06-2026 & Updated - 01-12-2026
 *
 * Project      : theroyalglow-webapp
 * Module Name  : scripts/register-schedules
 * Scope        : Background Jobs — QStash schedule registration
 *
 * Description  : Registers the hourly dispatcher for jobs without a native
 *                schedule. Existing direct and grouped job schedules keep
 *                ownership of their destinations during and after cutover.
 *
 * Notes        :
 * - Without --jobs the plan covers the dispatcher only. --dry prints the plan
 *   and changes nothing.
 * - The dispatcher is registered only once the admin origin serves its route:
 *   a GET must answer 405, which the POST-only route does without any work.
 * - At capacity, an explicit production handoff can reuse the lead follow-up
 *   slot. The dispatcher then runs follow-ups at the original cron minute.
 * - Paused, duplicate or differing selected schedules block the whole plan
 *   before any change, except that a run without --jobs updates a differing
 *   active schedule in place.
 ************************************************************/

import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { Client, type Schedule } from '@upstash/qstash'
import { rehearsalQStashOrigin } from '../../../scripts/release/rehearsal-config'
import {
  PRODUCTION_ADMIN_ORIGIN,
  PRODUCTION_GROUP_JOBS,
  readScheduleTargets,
  type ScheduleTarget,
  scheduleIssues,
} from '../src/lib/jobs/qstash-schedule-targets'
import { JOB_DISPATCHER, JOB_SCHEDULES, type JobSchedule } from '../src/lib/jobs/schedules'

type SchedulePlan = {
  job: JobSchedule
  destination: string
} & (
  | { action: 'keep' }
  | { action: 'create' | 'update'; scheduleId: string }
  | { action: 'blocked'; reason: string }
)
class ScheduleRegistrationError extends Error {}

// QStash's answer to a new schedule beyond the plan's limit of active schedules.
const SCHEDULE_LIMIT_STATUS = 412
const HANDOFF_JOB = 'lead-followups'
const HOUR_MS = 60 * 60 * 1000

function selectJobs(args: string[], production: boolean) {
  let parsed: { dry?: boolean; jobs?: string[]; 'reuse-slot'?: string[] }
  try {
    parsed = parseArgs({
      args,
      options: {
        dry: { type: 'boolean' },
        jobs: { type: 'string', multiple: true },
        'reuse-slot': { type: 'string', multiple: true },
      },
    }).values
  } catch {
    throw new ScheduleRegistrationError(
      'Use register-schedules [--dry] [--jobs key1,key2] [--reuse-slot lead-followups]',
    )
  }
  const dry = parsed.dry ?? false
  const reuseSlot = parsed['reuse-slot'] !== undefined
  if (
    reuseSlot &&
    (!production ||
      parsed['reuse-slot']?.length !== 1 ||
      parsed['reuse-slot'][0] !== HANDOFF_JOB ||
      parsed.jobs?.length !== 1 ||
      parsed.jobs[0] !== JOB_DISPATCHER.key)
  ) {
    throw new ScheduleRegistrationError(
      'Slot reuse requires production, --jobs job-dispatcher and --reuse-slot lead-followups',
    )
  }
  if (!parsed.jobs) return { jobs: [JOB_DISPATCHER], dry, scoped: false, reuseSlot }

  const keys = parsed.jobs[0]?.split(',').map((key) => key.trim()) ?? []
  const selectable = [
    JOB_DISPATCHER,
    ...JOB_SCHEDULES.filter(
      ({ key, optIn }) => optIn || (production && PRODUCTION_GROUP_JOBS.includes(key)),
    ),
  ]
  const dispatched = keys.filter(
    (key) =>
      JOB_SCHEDULES.some((job) => job.key === key) && !selectable.some((job) => job.key === key),
  )
  if (dispatched.length > 0) {
    throw new ScheduleRegistrationError(
      `${JOB_DISPATCHER.key} runs ${dispatched.join(', ')}; select ${JOB_DISPATCHER.key} instead`,
    )
  }
  const jobs = selectable.filter(({ key }) => keys.includes(key))
  if (parsed.jobs.length !== 1 || jobs.length !== keys.length || keys.length === 0) {
    throw new ScheduleRegistrationError(
      'Select unique canonical job keys as one comma-separated list',
    )
  }
  return { jobs, dry, scoped: true, reuseSlot }
}

/** QStash updates the destination and cron together when given an existing ID. */
function handoffSchedule(current: Schedule[], targets: ScheduleTarget[]) {
  const job = JOB_SCHEDULES.find(({ key }) => key === HANDOFF_JOB)
  const matches = targets.filter(({ path }) => path === job?.path)
  const [target] = matches
  if (
    !job ||
    !target ||
    matches.length !== 1 ||
    target.grouped ||
    scheduleIssues(job, target).length
  ) {
    throw new ScheduleRegistrationError(
      'Slot reuse requires one matching active direct lead-followups schedule',
    )
  }
  const { schedule } = target
  const headers = Object.entries(schedule.header ?? {})
  // The legacy schedule can declare a JSON content type even with no payload.
  // Both job handlers verify the raw body without using its content type.
  const hasCustomHeaders =
    headers.length > 1 ||
    headers.some(
      ([name, values]) =>
        name.toLowerCase() !== 'content-type' ||
        values.length !== 1 ||
        values[0]?.trim().toLowerCase() !== 'application/json',
    )
  if (
    !schedule.scheduleId ||
    current.filter(({ scheduleId }) => scheduleId === schedule.scheduleId).length !== 1 ||
    schedule.body ||
    schedule.bodyBase64 ||
    schedule.delay ||
    schedule.callback ||
    schedule.failureCallback ||
    schedule.queueName ||
    schedule.flowControlKey ||
    schedule.retryDelayExpression ||
    schedule.labels?.length ||
    schedule.label ||
    hasCustomHeaders
  ) {
    throw new ScheduleRegistrationError(
      'Refusing to replace a customized or ambiguous lead-followups schedule',
    )
  }
  // Allow the first hourly tick to start before the next native delivery.
  // A missed lead follow-up would otherwise be invisible after the overwrite.
  const now = Date.now()
  const firstTick = (Math.floor(now / HOUR_MS) + 1) * HOUR_MS
  const next = schedule.nextScheduleTime
  if (
    !next ||
    !Number.isSafeInteger(next) ||
    next <= firstTick + 5 * 60_000 ||
    firstTick - now < 5 * 60_000 ||
    next > now + 24 * HOUR_MS ||
    next % HOUR_MS !== 30 * 60_000
  ) {
    throw new ScheduleRegistrationError(
      'Allow five minutes before the next hourly tick and confirm the lead delivery follows it',
    )
  }
  return schedule
}

function planSchedule(
  base: string,
  job: JobSchedule,
  current: Schedule[],
  targets: ScheduleTarget[],
  scoped: boolean,
  keepExisting: boolean,
): SchedulePlan {
  const destination = `${base}${job.path}`
  const target = { job, destination }
  const matches = targets.filter(({ path }) => path === job.path)
  const [match] = matches
  if (!match) {
    if (keepExisting)
      return { ...target, action: 'blocked', reason: 'production URL group is missing' }
    // A rerun after a lost response uses the same ID for this exact destination.
    const scheduleId = `rgss-${createHash('sha256').update(destination).digest('hex').slice(0, 32)}`
    if (current.some((existing) => existing.scheduleId === scheduleId)) {
      return { ...target, action: 'blocked', reason: 'schedule ID already points elsewhere' }
    }
    return { ...target, action: 'create', scheduleId }
  }
  if (matches.length > 1) return { ...target, action: 'blocked', reason: 'duplicate schedules' }
  const { schedule, grouped } = match
  if (schedule.isPaused !== false) {
    return { ...target, action: 'blocked', reason: 'paused schedule requires explicit review' }
  }
  if (scheduleIssues(job, match).length === 0 && (!keepExisting || match.productionGroup)) {
    return { ...target, action: 'keep' }
  }
  if (grouped || keepExisting) {
    return { ...target, action: 'blocked', reason: 'production URL group differs' }
  }
  if (scoped) return { ...target, action: 'blocked', reason: 'existing schedule differs' }
  return { ...target, action: 'update', scheduleId: schedule.scheduleId }
}

function httpStatus(error: unknown) {
  return typeof error === 'object' && error !== null && 'status' in error ? error.status : undefined
}

/**
 * Whether the admin origin serves the dispatcher route. The route only has a
 * POST handler, so a deployed route answers a GET with 405 and does nothing;
 * a missing one answers 404.
 */
async function dispatcherRoute(destination: string) {
  try {
    const response = await fetch(destination, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    await response.body?.cancel()
    return response.status === 405 ? null : `answers HTTP ${response.status}`
  } catch {
    return 'did not answer'
  }
}

export async function registerSchedules(
  args: string[],
  env: { token?: string | undefined; appUrl?: string | undefined; provider?: string | undefined },
  report: (line: string) => void,
) {
  const url = URL.parse(env.appUrl ?? '')
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.href !== `${url.origin}/`) {
    throw new ScheduleRegistrationError(
      'NEXT_PUBLIC_APP_URL must be the public admin HTTP(S) origin',
    )
  }
  const production = url.origin === PRODUCTION_ADMIN_ORIGIN
  const { jobs, dry, scoped, reuseSlot } = selectJobs(args, production)
  const token = env.token?.trim()
  if (!token) throw new ScheduleRegistrationError('QSTASH_TOKEN is required')
  let baseUrl: string
  try {
    baseUrl = rehearsalQStashOrigin(env.provider?.trim() || undefined)
  } catch {
    throw new ScheduleRegistrationError('QSTASH_URL must be an Upstash QStash HTTPS origin')
  }

  const client = new Client({
    token,
    baseUrl,
    retry: false,
    devMode: false,
    enableTelemetry: false,
  })
  const current = await client.schedules.list()
  const targets = await readScheduleTargets(url.origin, client, current)
  const selectingDispatcher = jobs.includes(JOB_DISPATCHER)
  const selected =
    selectingDispatcher && production
      ? [
          ...new Set([
            ...jobs,
            ...JOB_SCHEDULES.filter(({ key }) => PRODUCTION_GROUP_JOBS.includes(key)),
          ]),
        ]
      : jobs
  const plan = selected.map((job) =>
    planSchedule(
      url.origin,
      job,
      current,
      targets,
      scoped,
      production && PRODUCTION_GROUP_JOBS.includes(job.key),
    ),
  )
  const dispatcher = plan.find(({ job }) => job === JOB_DISPATCHER)

  report(`${dry ? 'Dry run' : 'Registration plan'} for ${url.origin}`)
  for (const item of plan) {
    const action = item.action === 'blocked' ? item.reason : item.action
    report(`${item.job.key} ${item.job.cron} ${item.destination} ${action}`)
  }
  if (plan.some((item) => item.action === 'blocked')) {
    throw new ScheduleRegistrationError('Resolve the blocked schedules before applying the plan')
  }
  const handoff =
    reuseSlot && dispatcher?.action === 'create' ? handoffSchedule(current, targets) : undefined
  if (handoff) {
    report(
      'Reuse the lead-followups schedule ID for job-dispatcher. The dispatcher takes over lead follow-ups at their existing time.',
    )
  } else if (dispatcher) {
    report('Existing job schedules keep their destinations')
    if (dispatcher.action === 'create') {
      report('New dispatcher jobs begin with the first hourly tick')
    }
  }
  // Registering before the admin deployment would point the dispatcher at a 404.
  const routeProblem = dispatcher ? await dispatcherRoute(dispatcher.destination) : null
  if (routeProblem) {
    report(`${dispatcher?.destination} ${routeProblem}`)
    throw new ScheduleRegistrationError(
      `Deploy the admin app with ${JOB_DISPATCHER.path} before registering ${JOB_DISPATCHER.key}`,
    )
  }
  if (dry) return

  for (const item of plan) {
    if (item.action !== 'create' && item.action !== 'update') continue
    const id = handoff?.scheduleId ?? item.scheduleId
    try {
      if (handoff) {
        const latest = await client.schedules.list()
        const updated = await readScheduleTargets(url.origin, client, latest)
        if (
          updated.some(({ path }) => path === JOB_DISPATCHER.path) ||
          handoffSchedule(latest, updated).scheduleId !== id ||
          selected.some(
            (job) =>
              PRODUCTION_GROUP_JOBS.includes(job.key) &&
              planSchedule(url.origin, job, latest, updated, true, true).action !== 'keep',
          )
        ) {
          throw new ScheduleRegistrationError(
            'Production inventory changed during the handoff. Run a fresh dry run.',
          )
        }
      }
      const { scheduleId } = await client.schedules.create({
        scheduleId: id,
        destination: item.destination,
        cron: item.job.cron,
        method: 'POST',
      })
      if (scheduleId !== id) {
        throw new ScheduleRegistrationError(`QStash returned an unexpected ID for ${item.job.key}`)
      }
      report(`${item.job.key} ${handoff || item.action === 'update' ? 'updated' : 'created'}`)
    } catch (error) {
      if (httpStatus(error) !== SCHEDULE_LIMIT_STATUS) throw error
      throw new ScheduleRegistrationError(
        'QStash schedule capacity reached. Existing schedules were kept. Review capacity or the explicit production handoff.',
      )
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await registerSchedules(
      process.argv.slice(2),
      {
        token: process.env.QSTASH_TOKEN,
        appUrl: process.env.NEXT_PUBLIC_APP_URL,
        provider: process.env.QSTASH_URL,
      },
      console.log,
    )
  } catch (error) {
    // Provider failures can include request details. Keep token and payloads out of terminal logs.
    console.error(
      error instanceof ScheduleRegistrationError ? error.message : 'Schedule registration failed',
    )
    process.exitCode = 1
  }
}

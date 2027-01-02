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
 * - At the provider's schedule cap, leave every existing schedule in place.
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

function selectJobs(args: string[], production: boolean) {
  let parsed: { dry?: boolean; jobs?: string[] }
  try {
    parsed = parseArgs({
      args,
      options: { dry: { type: 'boolean' }, jobs: { type: 'string', multiple: true } },
    }).values
  } catch {
    throw new ScheduleRegistrationError('Use register-schedules [--dry] [--jobs key1,key2]')
  }
  const dry = parsed.dry ?? false
  if (!parsed.jobs) return { jobs: [JOB_DISPATCHER], dry, scoped: false }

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
  return { jobs, dry, scoped: true }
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
  const { jobs, dry, scoped } = selectJobs(args, production)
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
  if (dispatcher) {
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
    try {
      const { scheduleId } = await client.schedules.create({
        scheduleId: item.scheduleId,
        destination: item.destination,
        cron: item.job.cron,
        method: 'POST',
      })
      if (scheduleId !== item.scheduleId) {
        throw new ScheduleRegistrationError(`QStash returned an unexpected ID for ${item.job.key}`)
      }
      report(`${item.job.key} ${item.action === 'create' ? 'created' : 'updated'}`)
    } catch (error) {
      if (httpStatus(error) !== SCHEDULE_LIMIT_STATUS) throw error
      throw new ScheduleRegistrationError(
        'QStash schedule capacity reached. Make capacity available before retrying. Existing schedules were kept.',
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

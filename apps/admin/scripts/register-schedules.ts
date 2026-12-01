/************************************************************
 * Author       : KATABATHUNI BOSE
 * Date         : Created - 21-06-2026 & Updated - 01-12-2026
 *
 * Project      : theroyalglow-webapp
 * Module Name  : scripts/register-schedules
 * Scope        : Background Jobs — QStash schedule registration
 *
 * Description  : Registers the hourly job dispatcher, which runs every
 *                default job, and any opt-in job named with --jobs, which
 *                keeps a schedule of its own. Selecting the dispatcher also
 *                deletes the per-job schedules it replaces at the same origin:
 *                left in place, those jobs would run twice.
 *
 * Notes        :
 * - Without --jobs the plan covers the dispatcher only. --dry prints the plan
 *   and changes nothing.
 * - The dispatcher is registered only once the admin origin serves its route:
 *   a GET must answer 405, which the POST-only route does without any work.
 * - At the Free plan's limit of 10 active schedules QStash refuses a new
 *   dispatcher, so one replaced schedule is deleted to make room first.
 * - Until the dispatcher's next tick, the runs of the jobs whose schedules were
 *   deleted are published here, under the IDs the tick uses, so the hour of
 *   the change skips nothing.
 * - Paused, duplicate or differing selected schedules block the whole plan
 *   before any change, except that a run without --jobs updates a differing
 *   active schedule in place.
 ************************************************************/

import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { Client, type Schedule } from '@upstash/qstash'
import { rehearsalQStashOrigin } from '../../../scripts/release/rehearsal-config'
import { hourDispatched, nextTick, planDispatch, publishRuns } from '../src/lib/jobs/dispatch'
import { JOB_DISPATCHER, JOB_SCHEDULES, type JobSchedule } from '../src/lib/jobs/schedules'

type SchedulePlan = {
  job: JobSchedule
  destination: string
} & (
  | { action: 'keep' }
  | { action: 'create' | 'update'; scheduleId: string }
  | { action: 'blocked'; reason: string }
)
/** A per-job schedule the dispatcher replaces. */
type Replaced = { job: JobSchedule; schedule: Schedule }

class ScheduleRegistrationError extends Error {}

const DISPATCHED = JOB_SCHEDULES.filter(({ optIn }) => !optIn)
const SELECTABLE = [JOB_DISPATCHER, ...JOB_SCHEDULES.filter(({ optIn }) => optIn)]
// QStash's answer to a new schedule beyond the plan's limit of active schedules.
const SCHEDULE_LIMIT_STATUS = 412

function selectJobs(args: string[]) {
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
  const dispatched = keys.filter((key) => DISPATCHED.some((job) => job.key === key))
  if (dispatched.length > 0) {
    throw new ScheduleRegistrationError(
      `${JOB_DISPATCHER.key} runs ${dispatched.join(', ')}; select ${JOB_DISPATCHER.key} instead`,
    )
  }
  const jobs = SELECTABLE.filter(({ key }) => keys.includes(key))
  if (parsed.jobs.length !== 1 || jobs.length !== keys.length || keys.length === 0) {
    throw new ScheduleRegistrationError(
      'Select unique canonical job keys as one comma-separated list',
    )
  }
  return { jobs, dry, scoped: true }
}

function targets(schedule: Schedule, base: string, path: string) {
  const url = URL.parse(schedule.destination)
  return url?.origin === base && url.pathname.replace(/\/+$/, '') === path
}

function planSchedule(
  base: string,
  job: JobSchedule,
  current: Schedule[],
  scoped: boolean,
): SchedulePlan {
  const destination = `${base}${job.path}`
  const target = { job, destination }
  const matches = current.filter((schedule) => targets(schedule, base, job.path))
  const [match] = matches
  if (!match) {
    // A rerun after a lost response uses the same ID for this exact destination.
    const scheduleId = `rgss-${createHash('sha256').update(destination).digest('hex').slice(0, 32)}`
    if (current.some((existing) => existing.scheduleId === scheduleId)) {
      return { ...target, action: 'blocked', reason: 'schedule ID already points elsewhere' }
    }
    return { ...target, action: 'create', scheduleId }
  }
  if (matches.length > 1) return { ...target, action: 'blocked', reason: 'duplicate schedules' }
  if (match.isPaused !== false) {
    return { ...target, action: 'blocked', reason: 'paused schedule requires explicit review' }
  }
  const cron = match.cron.trim().replace(/\s+/g, ' ')
  if (match.destination === destination && cron === job.cron && match.method === 'POST') {
    return { ...target, action: 'keep' }
  }
  if (scoped) return { ...target, action: 'blocked', reason: 'existing schedule differs' }
  return { ...target, action: 'update', scheduleId: match.scheduleId }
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
  now: () => Date = () => new Date(),
) {
  const { jobs, dry, scoped } = selectJobs(args)
  const token = env.token?.trim()
  if (!token) throw new ScheduleRegistrationError('QSTASH_TOKEN is required')
  const url = URL.parse(env.appUrl ?? '')
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.href !== `${url.origin}/`) {
    throw new ScheduleRegistrationError(
      'NEXT_PUBLIC_APP_URL must be the public admin HTTP(S) origin',
    )
  }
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
  const plan = jobs.map((job) => planSchedule(url.origin, job, current, scoped))
  const dispatcher = plan.find(({ job }) => job === JOB_DISPATCHER)
  const replaced: Replaced[] = dispatcher
    ? DISPATCHED.flatMap((job) =>
        current
          .filter((schedule) => targets(schedule, url.origin, job.path))
          .map((schedule) => ({ job, schedule })),
      )
    : []
  // A dispatcher that has not ticked this hour yet leaves the rest of the hour
  // to the schedules it replaces, so their runs are published here instead.
  const lastTick =
    dispatcher?.action === 'create'
      ? undefined
      : current.find((schedule) => targets(schedule, url.origin, JOB_DISPATCHER.path))
          ?.lastScheduleTime
  const bridge = (deleted: readonly Replaced[]) =>
    hourDispatched(lastTick, now())
      ? []
      : [
          ...new Set(
            deleted.filter(({ schedule }) => schedule.isPaused === false).map(({ job }) => job),
          ),
        ]

  report(`${dry ? 'Dry run' : 'Registration plan'} for ${url.origin}`)
  for (const item of plan) {
    const action = item.action === 'blocked' ? item.reason : item.action
    report(`${item.job.key} ${item.job.cron} ${item.destination} ${action}`)
  }
  for (const { job, schedule } of replaced) {
    const paused = schedule.isPaused === false ? '' : ' (paused)'
    report(`${job.key} ${schedule.cron} ${schedule.destination} delete${paused}`)
  }
  const bridged = bridge(replaced)
  if (bridged.length > 0) {
    report(
      `The runs of ${bridged.length} replaced jobs due before the next hourly tick are published once`,
    )
  }
  // Registering before the admin deployment would point every job at a 404.
  const routeProblem = dispatcher ? await dispatcherRoute(dispatcher.destination) : null
  if (routeProblem) report(`${dispatcher?.destination} ${routeProblem}`)
  if (plan.some((item) => item.action === 'blocked')) {
    throw new ScheduleRegistrationError('Resolve the blocked schedules before applying the plan')
  }
  if (routeProblem) {
    throw new ScheduleRegistrationError(
      `Deploy the admin app with ${JOB_DISPATCHER.path} before registering ${JOB_DISPATCHER.key}`,
    )
  }
  if (dry) return

  const changedFrom = now()
  const apply = async (item: SchedulePlan) => {
    if (item.action !== 'create' && item.action !== 'update') return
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
  }

  const pending = [...replaced]
  const deleted: Replaced[] = []
  if (dispatcher) {
    try {
      await apply(dispatcher)
    } catch (error) {
      const freed =
        dispatcher.action === 'create' && httpStatus(error) === SCHEDULE_LIMIT_STATUS
          ? pending.shift()
          : undefined
      if (!freed) throw error
      await client.schedules.delete(freed.schedule.scheduleId)
      deleted.push(freed)
      report(`${freed.job.key} ${freed.schedule.scheduleId} deleted to make room`)
      try {
        await apply(dispatcher)
      } catch {
        throw new ScheduleRegistrationError(
          `${freed.job.key} no longer has a schedule and QStash still refused the dispatcher; run the registration again`,
        )
      }
    }
  }

  const failures: string[] = []
  for (const item of pending) {
    try {
      await client.schedules.delete(item.schedule.scheduleId)
      deleted.push(item)
      report(`${item.job.key} ${item.schedule.scheduleId} deleted`)
    } catch {
      failures.push(`${item.job.key} ${item.schedule.scheduleId} was not deleted`)
    }
  }

  const until = nextTick(now())
  const runs = planDispatch({ start: changedFrom, end: until }, bridge(deleted))
  if (runs.length > 0) {
    const outcome = await publishRuns(url.origin, runs, client)
    report(`${outcome.published} runs due before ${until.toISOString()} published`)
    for (const { job, runAt } of outcome.failed) {
      failures.push(`${job} run at ${runAt} was not published`)
    }
  }

  for (const item of plan) if (item !== dispatcher) await apply(item)
  if (failures.length > 0) {
    for (const line of failures) report(line)
    throw new ScheduleRegistrationError('Some changes did not complete; run the registration again')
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

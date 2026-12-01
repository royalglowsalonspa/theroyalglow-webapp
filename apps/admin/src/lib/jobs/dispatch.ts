/************************************************************
 * Author       : KATABATHUNI BOSE
 * Date         : Created - 01-12-2026 & Updated - 01-12-2026
 *
 * Project      : theroyalglow-webapp
 * Module Name  : dispatch (admin)
 * Scope        : Background Jobs — the hourly job dispatcher
 *
 * Description  : The QStash Free plan allows 10 active schedules, fewer than
 *                the admin jobs. One hourly schedule calls the dispatcher,
 *                which publishes every default job due in that hour as a
 *                QStash message timed to the minute the job's cron names. The
 *                crons in schedules.ts stay the source of truth, and each job
 *                route is called exactly as a schedule of its own would call it.
 *
 * Responsibilities :
 * - Work out the hour a tick covers, early and retried ticks included
 * - List each default job's runs in that hour from its cron
 * - Publish each run once, under a deduplication ID per run and destination
 *
 * Features / Functionality :
 * - dispatchWindow, planDispatch, publishRuns, dispatchDueJobs, adminOrigin
 *
 * Tech Stack   : TypeScript, node:crypto
 * Layer        : API Infrastructure
 *
 * Dependencies : @rgss/business (cronOccurrences), ./schedules
 *
 * Notes        :
 * - QStash keeps a deduplication ID for 10 minutes. The route asks for a
 *   failed tick to be retried after 60 seconds, so its retries republish
 *   inside that window and QStash drops the copies. A tick that dies without
 *   answering is retried on QStash's own backoff (12 s, 2.5 min, then 30 min);
 *   the last can republish a run the dead tick had sent. Jobs are idempotent
 *   for QStash's at-least-once delivery, which covers that case too.
 * - A run whose minute has passed (a retried tick) is delivered at once.
 ************************************************************/

import { createHash } from 'node:crypto'
import { cronOccurrences } from '@rgss/business'
import { DISPATCHED_JOBS, type JobSchedule } from './schedules'

const HOUR_MS = 60 * 60 * 1000
// QStash fires the tick on the hour. A tick up to five minutes early belongs
// to the coming hour; a retry later in the hour still belongs to that hour.
const EARLY_TICK_MS = 5 * 60 * 1000

export type DispatchWindow = { readonly start: Date; readonly end: Date }

/** The hour [start, end) that a tick at `now` publishes. */
export function dispatchWindow(now: Date): DispatchWindow {
  const start = Math.floor((now.getTime() + EARLY_TICK_MS) / HOUR_MS) * HOUR_MS
  return { start: new Date(start), end: new Date(start + HOUR_MS) }
}

/** The end of the clock hour containing `now`: when the next tick fires. */
export function nextTick(now: Date): Date {
  return new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS + HOUR_MS)
}

/**
 * Whether a tick at `lastTick` (Unix ms, as QStash reports a schedule's last
 * trigger) already published the runs due in the rest of `now`'s hour.
 */
export function hourDispatched(lastTick: number | undefined, now: Date): boolean {
  if (lastTick === undefined) return false
  return dispatchWindow(new Date(lastTick)).end.getTime() >= nextTick(now).getTime()
}

export type PlannedRun = { readonly job: JobSchedule; readonly runAt: Date }

/** Every run of `jobs` in the window, earliest first, then by job key. */
export function planDispatch(
  window: DispatchWindow,
  jobs: readonly JobSchedule[] = DISPATCHED_JOBS,
): PlannedRun[] {
  return jobs
    .flatMap((job) =>
      cronOccurrences(job.cron, window.start, window.end).map((runAt) => ({ job, runAt })),
    )
    .sort(
      (a, b) =>
        a.runAt.getTime() - b.runAt.getTime() ||
        (a.job.key < b.job.key ? -1 : Number(a.job.key > b.job.key)),
    )
}

/**
 * One ID per run and destination, so two environments sharing a QStash
 * account never suppress each other's runs. QStash rejects ":" and spaces.
 */
export function runDeduplicationId(destination: string, run: PlannedRun): string {
  const target = createHash('sha256').update(destination).digest('hex').slice(0, 12)
  return `rgss-${run.job.key}-${run.runAt.getTime() / 1000}-${target}`
}

/** The slice of the QStash client the dispatcher uses. */
export type RunPublisher = {
  publish(request: {
    url: string
    method: 'POST'
    notBefore: number
    deduplicationId: string
  }): Promise<{ messageId: string; deduplicated?: boolean }>
}

export type PublishOutcome = {
  /** Runs QStash accepted as new messages. */
  published: number
  /** Runs QStash already held from an earlier attempt. */
  deduplicated: number
  failed: { job: string; runAt: string; error: string }[]
}

/**
 * Publishes each run to `origin` + its job path, delivered at its minute.
 * Like a schedule's own delivery, the message is a POST without a body. A
 * failed run doesn't stop the others.
 */
export async function publishRuns(
  origin: string,
  runs: readonly PlannedRun[],
  publisher: RunPublisher,
): Promise<PublishOutcome> {
  const results = await Promise.all(
    runs.map(async (run) => {
      const url = `${origin}${run.job.path}`
      try {
        const { deduplicated } = await publisher.publish({
          url,
          method: 'POST',
          notBefore: run.runAt.getTime() / 1000,
          deduplicationId: runDeduplicationId(url, run),
        })
        return { run, deduplicated: deduplicated === true }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { run, error: message.slice(0, 300) }
      }
    }),
  )
  const outcome: PublishOutcome = { published: 0, deduplicated: 0, failed: [] }
  for (const result of results) {
    if ('error' in result) {
      outcome.failed.push({
        job: result.run.job.key,
        runAt: result.run.runAt.toISOString(),
        error: result.error,
      })
    } else if (result.deduplicated) {
      outcome.deduplicated++
    } else {
      outcome.published++
    }
  }
  return outcome
}

/** Publishes every default job run in the hour a tick at `now` covers. */
export async function dispatchDueJobs(options: {
  now: Date
  origin: string
  publisher: RunPublisher
  jobs?: readonly JobSchedule[]
}) {
  const window = dispatchWindow(options.now)
  const runs = planDispatch(window, options.jobs)
  const outcome = await publishRuns(options.origin, runs, options.publisher)
  return {
    window: { start: window.start.toISOString(), end: window.end.toISOString() },
    runs: runs.length,
    ...outcome,
  }
}

/** `value` as a bare HTTP(S) origin, or null when it is anything else. */
export function adminOrigin(value: string | undefined): string | null {
  let url: URL
  try {
    url = new URL(value?.trim() ?? '')
  } catch {
    return null
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.href !== `${url.origin}/`) return null
  return url.origin
}

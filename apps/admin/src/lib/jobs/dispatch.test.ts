// @vitest-environment node
/************************************************************
 * Module Name  : jobs/dispatch.test
 * Scope        : Background Jobs — the hourly job dispatcher
 *
 * Description  : Every default job's cron is readable, consecutive hourly
 *                ticks publish each run exactly once, a retried tick reuses
 *                the same deduplication IDs, and a failed publish neither
 *                stops the others nor goes unreported.
 ************************************************************/

import { cronOccurrences, parseCron } from '@rgss/business'
import { describe, expect, it, vi } from 'vitest'
import {
  adminOrigin,
  dispatchDueJobs,
  dispatchWindow,
  hourDispatched,
  nextTick,
  planDispatch,
  publishRuns,
  type RunPublisher,
  runDeduplicationId,
} from './dispatch'
import { DISPATCHED_JOBS, JOB_DISPATCHER, JOB_SCHEDULES } from './schedules'

const HOUR_MS = 60 * 60 * 1000
const origin = 'https://admin.theroyalglow.in'
const at = (iso: string) => new Date(iso)
const runList = (runs: ReturnType<typeof planDispatch>) =>
  runs.map(({ job, runAt }) => `${runAt.toISOString().slice(11, 16)} ${job.key}`)

function publisher(respond: RunPublisher['publish'] = async () => ({ messageId: 'msg' })) {
  const publish = vi.fn(respond)
  return { publish }
}

describe('job schedules', () => {
  it('gives every job and the dispatcher a cron the dispatcher can read', () => {
    for (const job of [JOB_DISPATCHER, ...JOB_SCHEDULES]) {
      expect(() => parseCron(job.cron), job.key).not.toThrow()
    }
  })

  it('dispatches every job except the opt-in ones', () => {
    expect(DISPATCHED_JOBS.map(({ key }) => key)).toEqual(
      JOB_SCHEDULES.filter(({ optIn }) => !optIn).map(({ key }) => key),
    )
    expect(DISPATCHED_JOBS.some(({ optIn }) => optIn)).toBe(false)
    expect(DISPATCHED_JOBS).toHaveLength(21)
  })
})

describe('dispatchWindow', () => {
  it.each([
    ['2026-12-01T10:00:00.300Z', '2026-12-01T10:00:00.000Z', 'the tick on the hour'],
    ['2026-12-01T09:56:00.000Z', '2026-12-01T10:00:00.000Z', 'a tick up to 5 minutes early'],
    ['2026-12-01T10:33:00.000Z', '2026-12-01T10:00:00.000Z', 'a retry later in the hour'],
    ['2026-12-01T09:54:59.000Z', '2026-12-01T09:00:00.000Z', 'a tick before the margin'],
  ])('maps %s to the hour from %s (%s)', (now, start) => {
    const window = dispatchWindow(at(now))
    expect(window.start.toISOString()).toBe(start)
    expect(window.end.getTime() - window.start.getTime()).toBe(HOUR_MS)
  })
})

describe('planDispatch', () => {
  it('publishes each run of every default job exactly once across a week of ticks', () => {
    const weekStart = at('2026-11-29T00:00:00Z')
    const runs = Array.from({ length: 7 * 24 }, (_, hour) =>
      planDispatch(dispatchWindow(new Date(weekStart.getTime() + hour * HOUR_MS))),
    ).flat()
    for (const job of DISPATCHED_JOBS) {
      const expected = cronOccurrences(
        job.cron,
        weekStart,
        new Date(weekStart.getTime() + 7 * 24 * HOUR_MS),
      )
      const planned = runs.filter((run) => run.job === job).map(({ runAt }) => runAt.getTime())
      expect(planned, job.key).toEqual(expected.map((date) => date.getTime()))
    }
    expect(runs.some(({ job }) => job.optIn)).toBe(false)
  })

  it('times each run to its own cron minute, earliest first', () => {
    // Tuesday 18:00 UTC is 23:30 IST: the nightly maintenance block.
    expect(runList(planDispatch(dispatchWindow(at('2026-12-01T18:00:00Z'))))).toEqual([
      '18:00 appointment-reminders',
      '18:00 nightly-sales-summary',
      '18:15 appointment-reminders',
      '18:30 appointment-reminders',
      '18:30 membership-auto-expire',
      '18:35 offer-auto-expire',
      '18:40 gems-auto-expire',
      '18:45 appointment-reminders',
      '18:45 service-drift-reconcile',
      '18:50 customer-stats-reconcile',
      '18:55 realtime-revocations',
    ])
  })

  it('runs the weekly and monthly jobs only in their own hour', () => {
    // Monday 30/11 02:00 UTC holds the weekly report; 01/12 19:00 UTC the GST summary.
    expect(runList(planDispatch(dispatchWindow(at('2026-11-30T02:00:00Z'))))).toContain(
      '02:30 weekly-report',
    )
    expect(runList(planDispatch(dispatchWindow(at('2026-12-01T02:00:00Z'))))).not.toContain(
      '02:30 weekly-report',
    )
    expect(runList(planDispatch(dispatchWindow(at('2026-12-01T19:00:00Z'))))).toContain(
      '19:30 monthly-gst-summary',
    )
  })
})

describe('runDeduplicationId', () => {
  const [run] = planDispatch(dispatchWindow(at('2026-12-01T18:00:00Z')))
  if (!run) throw new Error('Expected a run at 18:00')

  it('names the job and the run time, and contains no ":" or spaces', () => {
    const id = runDeduplicationId(`${origin}${run.job.path}`, run)
    expect(id).toMatch(/^rgss-appointment-reminders-1796148000-[0-9a-f]{12}$/)
    expect(id).not.toMatch(/[:\s]/)
  })

  it('is the same on every attempt and differs between environments', () => {
    const destination = `${origin}${run.job.path}`
    expect(runDeduplicationId(destination, run)).toBe(runDeduplicationId(destination, run))
    expect(runDeduplicationId(`https://admin.rehearsal.example${run.job.path}`, run)).not.toBe(
      runDeduplicationId(destination, run),
    )
  })
})

describe('publishRuns', () => {
  const runs = planDispatch(dispatchWindow(at('2026-12-01T18:00:00Z')))

  it('POSTs each run without a body, not before its minute, under its deduplication ID', async () => {
    const target = publisher()
    const outcome = await publishRuns(origin, runs, target)
    expect(outcome).toEqual({ published: runs.length, deduplicated: 0, failed: [] })
    expect(target.publish).toHaveBeenCalledTimes(runs.length)
    for (const run of runs) {
      const url = `${origin}${run.job.path}`
      expect(target.publish).toHaveBeenCalledWith({
        url,
        method: 'POST',
        notBefore: run.runAt.getTime() / 1000,
        deduplicationId: runDeduplicationId(url, run),
      })
    }
  })

  it('counts runs QStash already held and keeps publishing past a failure', async () => {
    const target = publisher(async ({ url, notBefore }) => {
      if (url.endsWith('/gems-auto-expire')) throw new Error(`QStash refused ${'x'.repeat(400)}`)
      return { messageId: 'msg', deduplicated: notBefore === 1796148000 }
    })
    const outcome = await publishRuns(origin, runs, target)
    expect(target.publish).toHaveBeenCalledTimes(runs.length)
    expect(outcome.deduplicated).toBe(2)
    expect(outcome.published).toBe(runs.length - 3)
    expect(outcome.failed).toEqual([
      { job: 'gems-auto-expire', runAt: '2026-12-01T18:40:00.000Z', error: expect.any(String) },
    ])
    expect(outcome.failed[0]?.error.length).toBe(300)
  })
})

describe('dispatchDueJobs', () => {
  it('publishes the same runs under the same IDs when QStash retries the tick', async () => {
    const first = publisher()
    const retry = publisher()
    const tick = await dispatchDueJobs({
      now: at('2026-12-01T18:00:00.200Z'),
      origin,
      publisher: first,
    })
    await dispatchDueJobs({ now: at('2026-12-01T18:03:00Z'), origin, publisher: retry })
    expect(tick).toEqual({
      window: { start: '2026-12-01T18:00:00.000Z', end: '2026-12-01T19:00:00.000Z' },
      runs: 11,
      published: 11,
      deduplicated: 0,
      failed: [],
    })
    expect(retry.publish.mock.calls).toEqual(first.publish.mock.calls)
  })
})

describe('nextTick and hourDispatched', () => {
  const now = at('2026-12-01T18:20:00Z')

  it('finds the end of the current clock hour', () => {
    expect(nextTick(now).toISOString()).toBe('2026-12-01T19:00:00.000Z')
    expect(nextTick(at('2026-12-01T18:00:00Z')).toISOString()).toBe('2026-12-01T19:00:00.000Z')
  })

  it.each([
    [undefined, false, 'a dispatcher that never ticked'],
    [Date.parse('2026-12-01T18:00:00.400Z'), true, 'a tick this hour'],
    [Date.parse('2026-12-01T17:59:58.000Z'), true, 'a slightly early tick for this hour'],
    [Date.parse('2026-12-01T17:00:00.400Z'), false, 'a tick last hour'],
  ])('reads a last tick of %s as %s (%s)', (lastTick, expected, _case) => {
    expect(hourDispatched(lastTick, now)).toBe(expected)
  })
})

describe('adminOrigin', () => {
  it.each([
    ['https://admin.theroyalglow.in', 'https://admin.theroyalglow.in'],
    [' https://admin.theroyalglow.in/ ', 'https://admin.theroyalglow.in'],
    ['http://localhost:3001', 'http://localhost:3001'],
  ])('accepts %j', (value, expected) => {
    expect(adminOrigin(value)).toBe(expected)
  })

  it.each([
    undefined,
    '',
    'admin.theroyalglow.in',
    'ftp://admin.theroyalglow.in',
    'https://admin.theroyalglow.in/api',
    'https://admin.theroyalglow.in/?x=1',
    'https://user:secret@admin.theroyalglow.in',
  ])('rejects %j', (value) => {
    expect(adminOrigin(value)).toBeNull()
  })
})

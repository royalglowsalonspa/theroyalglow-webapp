import type { Client, Schedule } from '@upstash/qstash'
import { DISPATCHED_JOBS, type JobSchedule } from './schedules'

export const PRODUCTION_ADMIN_ORIGIN = 'https://admin.theroyalglow.in'
const PRODUCTION_JOB_GROUP = 'rgss-production-quarter-hour-jobs'
export const PRODUCTION_GROUP_JOBS: readonly string[] = [
  'appointment-reminders',
  'invoice-staff-roster',
  'invoice-outbox',
]

export type ScheduleTarget = {
  schedule: Schedule
  path: string
  grouped: boolean
  productionGroup?: true
  destinationMatches: boolean
}

export function scheduleIssues(job: JobSchedule, target: ScheduleTarget) {
  const { schedule, destinationMatches } = target
  return [
    ...(destinationMatches ? [] : ['destination']),
    ...(schedule.cron.trim().replace(/\s+/g, ' ') === job.cron ? [] : ['cron']),
    ...(schedule.method === 'POST' ? [] : ['method']),
    ...(schedule.isPaused === false ? [] : ['paused']),
  ]
}

/** Native schedules own their destinations even when paused for maintenance. */
export function jobsWithoutNativeSchedules(origin: string, targets: ScheduleTarget[]) {
  const scheduledPaths = new Set(targets.map(({ path }) => path))
  return DISPATCHED_JOBS.filter(
    ({ key, path }) =>
      !scheduledPaths.has(path) &&
      !(origin === PRODUCTION_ADMIN_ORIGIN && PRODUCTION_GROUP_JOBS.includes(key)),
  )
}

export async function readScheduleTargets(
  origin: string,
  client: Pick<Client, 'urlGroups'>,
  schedules: Schedule[],
): Promise<ScheduleTarget[]> {
  const targets: ScheduleTarget[] = []
  for (const schedule of schedules) {
    const path = adminJobPath(origin, schedule.destination)
    if (!path) continue
    targets.push({
      schedule,
      path,
      grouped: false,
      destinationMatches: schedule.destination === `${origin}${path}`,
    })
  }

  const groups = schedules.filter(
    ({ destination }) =>
      /^[a-zA-Z0-9_.-]+$/.test(destination) &&
      !(origin === PRODUCTION_ADMIN_ORIGIN && destination === PRODUCTION_JOB_GROUP),
  )
  const expanded = await Promise.all(
    groups.map(async (schedule) => ({
      schedule,
      group: await client.urlGroups.get(schedule.destination),
    })),
  )
  for (const { schedule, group } of expanded) {
    for (const { url } of group.endpoints) {
      const path = adminJobPath(origin, url)
      if (path)
        targets.push({
          schedule,
          path,
          grouped: true,
          destinationMatches: url === `${origin}${path}`,
        })
    }
  }
  if (origin !== PRODUCTION_ADMIN_ORIGIN) return targets
  const sharedSchedules = schedules.filter(
    ({ destination }) => destination === PRODUCTION_JOB_GROUP,
  )
  if (!sharedSchedules.length) return targets

  const group = await client.urlGroups.get(PRODUCTION_JOB_GROUP)
  const validMembers =
    group.name === PRODUCTION_JOB_GROUP &&
    Array.isArray(group.endpoints) &&
    group.endpoints.length === PRODUCTION_GROUP_JOBS.length &&
    PRODUCTION_GROUP_JOBS.every((job) =>
      group.endpoints.some(({ name, url }) => name === job && url === `${origin}/api/jobs/${job}`),
    )

  for (const schedule of sharedSchedules) {
    for (const job of PRODUCTION_GROUP_JOBS) {
      targets.push({
        schedule,
        path: `/api/jobs/${job}`,
        grouped: true,
        productionGroup: true,
        destinationMatches: validMembers,
      })
    }
  }
  // A drifted group may also contain new Admin endpoints. Treat those as
  // native-owned too, so the dispatcher cannot double-publish them.
  if (!validMembers && Array.isArray(group.endpoints)) {
    for (const { url } of group.endpoints) {
      const path = adminJobPath(origin, url)
      if (!path) continue
      if (PRODUCTION_GROUP_JOBS.some((job) => path === `/api/jobs/${job}`)) continue
      for (const schedule of sharedSchedules) {
        targets.push({ schedule, path, grouped: true, destinationMatches: false })
      }
    }
  }
  return targets
}

function adminJobPath(origin: string, destination: string): string | undefined {
  const url = URL.parse(destination)
  if (url?.origin === origin && url.pathname.startsWith('/api/jobs/')) {
    return url.pathname.replace(/\/+$/, '')
  }
}

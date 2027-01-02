import type { Client, Schedule } from '@upstash/qstash'

export const PRODUCTION_ADMIN_ORIGIN = 'https://admin.theroyalglow.in'
const PRODUCTION_JOB_GROUP = 'rgss-production-quarter-hour-jobs'
const PRODUCTION_GROUP_JOBS = ['appointment-reminders', 'invoice-staff-roster', 'invoice-outbox']

export type ScheduleTarget = {
  schedule: Schedule
  path: string
  grouped: boolean
  destinationMatches: boolean
}

export async function readScheduleTargets(
  origin: string,
  client: Pick<Client, 'urlGroups'>,
  schedules: Schedule[],
): Promise<ScheduleTarget[]> {
  const targets: ScheduleTarget[] = []
  for (const schedule of schedules) {
    const url = URL.parse(schedule.destination)
    if (url?.origin !== origin || !url.pathname.startsWith('/api/jobs/')) continue
    const path = url.pathname.replace(/\/+$/, '')
    targets.push({
      schedule,
      path,
      grouped: false,
      destinationMatches: schedule.destination === `${origin}${path}`,
    })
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
        destinationMatches: validMembers,
      })
    }
  }
  return targets
}

/************************************************************
 * Author       : KATABATHUNI BOSE
 * Date         : Created - 01-12-2026 & Updated - 01-12-2026
 *
 * Project      : theroyalglow-webapp
 * Module Name  : POST /api/jobs/dispatch
 * Scope        : API — Background Jobs
 *
 * Description  : Target of the hourly `job-dispatcher` QStash schedule. It
 *                publishes every default job due in the hour as a QStash
 *                message timed to the job's own cron minute, so one schedule
 *                runs all of them (lib/jobs/dispatch.ts).
 *
 * Responsibilities :
 * - Verify the QStash signature before doing any work
 * - Publish the hour's runs; answer 500 with Retry-After when any fails
 * - Ping the JOB_DISPATCHER heartbeat once every run is published
 *
 * Features / Functionality :
 * - Early and retried ticks publish the same hour under the same IDs
 *
 * Tech Stack   : Next.js 16 (Route Handler), @upstash/qstash
 * Layer        : API (Thin Orchestrator)
 *
 * Dependencies : @/lib/jobs/dispatch, @/lib/jobs/heartbeat, @/lib/jobs/verify,
 *                @rgss/logger, @upstash/qstash
 *
 * Notes        :
 * - Needs QSTASH_TOKEN (QSTASH_URL for a regional QStash) and the admin
 *   origin in NEXT_PUBLIC_APP_URL; without them it answers 503.
 * - The heartbeat is pinged only after a complete dispatch. If the dispatcher
 *   stops, jobs without their own schedule stop, so alert on this monitor.
 ************************************************************/

import { createLogger } from '@rgss/logger'
import { Client } from '@upstash/qstash'
import { adminOrigin, dispatchDueJobs } from '@/lib/jobs/dispatch'
import { pingHeartbeat } from '@/lib/jobs/heartbeat'
import { jobsWithoutNativeSchedules, readScheduleTargets } from '@/lib/jobs/qstash-schedule-targets'
import { verifyQStashSignature } from '@/lib/jobs/verify'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const logger = createLogger({
  service: 'admin:jobs:dispatch',
  environment: process.env.NODE_ENV ?? 'development',
})

// QStash keeps a deduplication ID for 10 minutes. A retry a minute later
// republishes inside that window, so runs an earlier attempt sent are dropped.
const RETRY_AFTER = { 'Retry-After': '60' }

export const POST = async (req: Request) => {
  const bodyText = await req.text()
  if (!(await verifyQStashSignature(req, bodyText))) {
    return new Response('Unauthorized', { status: 401 })
  }

  const token = process.env.QSTASH_TOKEN?.trim()
  const origin = adminOrigin(process.env.NEXT_PUBLIC_APP_URL)
  if (!token || !origin) {
    logger.error('[job:dispatch] needs QSTASH_TOKEN and the admin origin in NEXT_PUBLIC_APP_URL')
    return new Response('Dispatcher unavailable', { status: 503, headers: RETRY_AFTER })
  }

  const messageId = req.headers.get('upstash-message-id')
  if (!messageId) return new Response('Missing scheduled message ID', { status: 400 })

  try {
    const baseUrl = process.env.QSTASH_URL?.trim()
    const publisher = new Client({
      token,
      ...(baseUrl ? { baseUrl } : {}),
      devMode: false,
      enableTelemetry: false,
    })
    const message = await publisher.messages.get(messageId)
    if (
      message.messageId !== messageId ||
      !message.scheduleId ||
      message.url !== `${origin}/api/jobs/dispatch` ||
      !Number.isSafeInteger(message.createdAt) ||
      message.createdAt <= 0
    ) {
      return new Response('Invalid scheduled dispatcher message', { status: 400 })
    }
    const targets = await readScheduleTargets(origin, publisher, await publisher.schedules.list())
    const result = await dispatchDueJobs({
      now: new Date(message.createdAt),
      origin,
      publisher,
      jobs: jobsWithoutNativeSchedules(origin, targets),
    })
    if (result.failed.length > 0) {
      logger.error('[job:dispatch] some runs were not published', {
        window: result.window,
        failed: result.failed,
      })
      return new Response('Dispatch incomplete', { status: 500, headers: RETRY_AFTER })
    }
    await pingHeartbeat('JOB_DISPATCHER')
    return Response.json({ success: true, ...result })
  } catch (error) {
    logger.error('[job:dispatch] failed', {
      error: error instanceof Error ? error.message : String(error),
    })
    return new Response('Job failed', { status: 500, headers: RETRY_AFTER })
  }
}

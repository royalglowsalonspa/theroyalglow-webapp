/************************************************************
 * Author       : KATABATHUNI BOSE
 * Date         : Created - 25-10-2026 & Updated - 25-10-2026
 *
 * Project      : theroyalglow-webapp
 * Module Name  : POST /api/jobs/pending-booking-closeout
 * Scope        : API — Background Jobs
 *
 * Description  : Dedicated signed endpoint for running the same overdue
 *                pending booking cancellation as the midnight IST job.
 *
 * Responsibilities :
 * - Verify the QStash signature before doing any work
 * - Run the shared status-guarded closeout and return the count
 *
 * Features / Functionality :
 * - IST end-instant predicate: never closes an appointment still to come
 * - First run also sweeps the backlog from earlier days
 *
 * Tech Stack   : Next.js 16 (Route Handler)
 * Layer        : API (Thin Orchestrator)
 *
 * Dependencies : @/lib/jobs/pending-booking-closeout, @/lib/jobs/verify, @rgss/logger
 *
 * Notes        :
 * - Business rule: a booking not confirmed, rejected or cancelled by the end
 *   of its day is cancelled once its slot has ended. Confirmed and in-progress
 *   bookings remain with the front desk. QStash at-least-once retries are safe.
 ************************************************************/

import { createLogger } from '@rgss/logger'
import { runPendingBookingCloseout } from '@/lib/jobs/pending-booking-closeout'
import { verifyQStashSignature } from '@/lib/jobs/verify'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const logger = createLogger({
  service: 'admin:jobs:pending-booking-closeout',
  environment: process.env.NODE_ENV ?? 'development',
})

export const POST = async (req: Request) => {
  const bodyText = await req.text()
  if (!(await verifyQStashSignature(req, bodyText))) {
    return new Response('Unauthorized', { status: 401 })
  }

  try {
    const closed = await runPendingBookingCloseout()
    return Response.json({ success: true, closed })
  } catch (error) {
    // Return 500 so QStash retries with backoff; the UPDATE is status-guarded.
    logger.error('[job:pending-booking-closeout] failed', {
      error: error instanceof Error ? error.message : String(error),
    })
    return new Response('Job failed', { status: 500 })
  }
}

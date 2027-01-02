import { closeLapsedPendingBookings } from '@rgss/db/queries'
import { createLogger } from '@rgss/logger'
import { publishBookingEvent } from '@/lib/realtime/publish'
import { pingHeartbeat } from './heartbeat'

const logger = createLogger({
  service: 'admin:jobs:pending-booking-closeout',
  environment: process.env.NODE_ENV ?? 'development',
})

/** Shared by the midnight schedule and the signed dedicated endpoint. */
export async function runPendingBookingCloseout() {
  const closed = await closeLapsedPendingBookings()
  for (const row of closed) {
    await publishBookingEvent({
      bookingId: row.id,
      branchId: row.branchId,
      customerId: row.customerId,
      event: 'status_changed',
      data: { status: 'cancelled' },
    })
  }
  logger.info('Cancelled overdue pending bookings', { closedCount: closed.length })
  await pingHeartbeat('PENDING_CLOSEOUT')
  return closed.length
}

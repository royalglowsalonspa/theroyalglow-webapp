/************************************************************
 * Module Name  : waitlist/status
 * Scope        : Business Logic — waitlist lifecycle
 *
 * Description  : waiting → notified | cancelled | expired;
 *                notified → booked | cancelled | expired;
 *                booked, expired and cancelled are terminal. Moved here from
 *                the admin waitlist route so the database guard (migration
 *                0046) and the route share one table.
 ************************************************************/
import type { WaitlistStatus } from '@rgss/types'
import { canTransition, type TransitionTable } from '../state/transitions'

export const WAITLIST_STATUS_TRANSITIONS: TransitionTable<WaitlistStatus> = {
  waiting: ['notified', 'cancelled', 'expired'],
  notified: ['booked', 'cancelled', 'expired'],
  booked: [],
  expired: [],
  cancelled: [],
}

export function isWaitlistTransitionAllowed(from: WaitlistStatus, to: WaitlistStatus): boolean {
  return canTransition(WAITLIST_STATUS_TRANSITIONS, from, to)
}

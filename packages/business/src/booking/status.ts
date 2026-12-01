/************************************************************
 * Module Name  : booking/status
 * Scope        : Business Logic — booking lifecycle
 *
 * Description  : The booking lifecycle as one table. Every route, query and job
 *                that changes `booking.status` follows it, and the database
 *                trigger from migration 0046 refuses any other move.
 *
 *                pending     → confirmed (approved), rejected, cancelled,
 *                              no_show (closed unactioned after its slot)
 *                confirmed   → in_progress (started), completed (salon
 *                              checkout without a start), cancelled, no_show
 *                in_progress → completed
 *                completed, cancelled, rejected, no_show, rescheduled: terminal
 *
 *                A membership session must start before it completes, so it
 *                can't go from confirmed to completed.
 *
 * Responsibilities :
 * - BOOKING_STATUS_TRANSITIONS / MEMBERSHIP_SESSION_STATUS_TRANSITIONS
 * - isBookingTransitionAllowed(from, to, { membershipSession })
 * - isBookingUnstarted(status): pending or confirmed, so it can still be moved
 *   or cancelled
 *
 * Notes        : Moving a booking to another slot keeps its status; it is not
 *                a transition. No code writes `rescheduled` any more; older
 *                rows keep it as a terminal state. A new booking starts as
 *                pending (customer request, gems redemption), confirmed
 *                (walk-in, a session booked ahead), in_progress ("Record now")
 *                or completed (a historical session recorded by the Developer).
 ************************************************************/
import type { BookingStatusFilter } from '@rgss/types'
import { canTransition, type TransitionTable } from '../state/transitions'

export type BookingStatus = BookingStatusFilter

export const BOOKING_STATUS_TRANSITIONS: TransitionTable<BookingStatus> = {
  pending: ['confirmed', 'rejected', 'cancelled', 'no_show'],
  confirmed: ['in_progress', 'completed', 'cancelled', 'no_show'],
  in_progress: ['completed'],
  completed: [],
  cancelled: [],
  rejected: [],
  no_show: [],
  rescheduled: [],
}

/** A membership session's lifecycle: the same, except it must start first. */
export const MEMBERSHIP_SESSION_STATUS_TRANSITIONS: TransitionTable<BookingStatus> = {
  ...BOOKING_STATUS_TRANSITIONS,
  confirmed: ['in_progress', 'cancelled', 'no_show'],
}

export function isBookingTransitionAllowed(
  from: BookingStatus,
  to: BookingStatus,
  options: { membershipSession?: boolean } = {},
): boolean {
  const table = options.membershipSession
    ? MEMBERSHIP_SESSION_STATUS_TRANSITIONS
    : BOOKING_STATUS_TRANSITIONS
  return canTransition(table, from, to)
}

/** The statuses of a booking that hasn't started: it can still be moved or cancelled. */
export const BOOKING_UNSTARTED_STATUSES = ['pending', 'confirmed'] as const

export function isBookingUnstarted(status: string): status is 'pending' | 'confirmed' {
  return (BOOKING_UNSTARTED_STATUSES as readonly string[]).includes(status)
}

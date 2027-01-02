/************************************************************
 * Module Name  : membership/status
 * Scope        : Business Logic — SPA membership lifecycle
 *
 * Description  : A membership is active until it expires (the nightly
 *                membership-auto-expire job, once `expires_at` has passed) or
 *                is cancelled from the admin portal. Both are final: expiry is
 *                never extended and a cancelled membership isn't reopened.
 *                Migration 0046 refuses any other move in the database.
 ************************************************************/
import { canTransition, type TransitionTable } from '../state/transitions'

export const SPA_MEMBERSHIP_STATUSES = ['active', 'expired', 'cancelled'] as const
export type SpaMembershipStatus = (typeof SPA_MEMBERSHIP_STATUSES)[number]

export const SPA_MEMBERSHIP_STATUS_TRANSITIONS: TransitionTable<SpaMembershipStatus> = {
  active: ['expired', 'cancelled'],
  expired: [],
  cancelled: [],
}

export function isMembershipTransitionAllowed(
  from: SpaMembershipStatus,
  to: SpaMembershipStatus,
): boolean {
  return canTransition(SPA_MEMBERSHIP_STATUS_TRANSITIONS, from, to)
}

import { describe, expect, it } from 'vitest'
import { isCustomerCancellable } from '../booking/policy'
import {
  BOOKING_STATUS_TRANSITIONS,
  isBookingTransitionAllowed,
  isBookingUnstarted,
} from '../booking/status'
import { isBranchTransitionAllowed } from '../branch/status'
import { isMembershipTransitionAllowed } from '../membership/status'
import { canTransition, transitionPairs } from './transitions'

describe('transition tables', () => {
  it('lists every allowed move once and nothing for terminal states', () => {
    const table = { a: ['b'], b: ['a', 'c'], c: [] } as const
    expect(transitionPairs(table)).toEqual([
      ['a', 'b'],
      ['b', 'a'],
      ['b', 'c'],
    ])
    expect(canTransition(table, 'c', 'a')).toBe(false)
    expect(canTransition(table, 'a', 'a')).toBe(false)
  })
})

describe('booking lifecycle', () => {
  it('ends in completed, cancelled, rejected, no_show or rescheduled', () => {
    for (const status of [
      'completed',
      'cancelled',
      'rejected',
      'no_show',
      'rescheduled',
    ] as const) {
      expect(BOOKING_STATUS_TRANSITIONS[status]).toEqual([])
    }
  })

  it('completes a salon booking from confirmed but a membership session only after it starts', () => {
    expect(isBookingTransitionAllowed('confirmed', 'completed')).toBe(true)
    expect(isBookingTransitionAllowed('confirmed', 'completed', { membershipSession: true })).toBe(
      false,
    )
    expect(
      isBookingTransitionAllowed('in_progress', 'completed', { membershipSession: true }),
    ).toBe(true)
  })

  it('never cancels, rejects or misses a booking under way', () => {
    for (const to of ['cancelled', 'rejected', 'no_show', 'confirmed', 'pending'] as const) {
      expect(isBookingTransitionAllowed('in_progress', to)).toBe(false)
    }
  })

  it('rejects only pending bookings', () => {
    expect(isBookingTransitionAllowed('pending', 'rejected')).toBe(true)
    expect(isBookingTransitionAllowed('confirmed', 'rejected')).toBe(false)
  })

  it('cancels overdue pending requests and reserves no-show for confirmed bookings', () => {
    for (const membershipSession of [false, true]) {
      expect(isBookingTransitionAllowed('pending', 'cancelled', { membershipSession })).toBe(true)
      expect(isBookingTransitionAllowed('pending', 'no_show', { membershipSession })).toBe(false)
      expect(isBookingTransitionAllowed('confirmed', 'no_show', { membershipSession })).toBe(true)
    }
  })

  it('lets a customer cancel or move only a booking that has not started', () => {
    expect(['pending', 'confirmed'].filter(isCustomerCancellable)).toEqual(['pending', 'confirmed'])
    for (const status of ['in_progress', 'completed', 'cancelled', 'rejected', 'no_show', 'x']) {
      expect(isCustomerCancellable(status)).toBe(false)
      expect(isBookingUnstarted(status)).toBe(false)
    }
  })
})

describe('membership and branch lifecycles', () => {
  it('keeps expired and cancelled memberships final', () => {
    expect(isMembershipTransitionAllowed('active', 'expired')).toBe(true)
    expect(isMembershipTransitionAllowed('active', 'cancelled')).toBe(true)
    expect(isMembershipTransitionAllowed('expired', 'active')).toBe(false)
    expect(isMembershipTransitionAllowed('cancelled', 'active')).toBe(false)
  })

  it('never reopens a shut-down branch or sends an open one back to opens_soon', () => {
    for (const to of ['operational', 'temporarily_closed', 'opens_soon'] as const) {
      expect(isBranchTransitionAllowed('shutdown', to)).toBe(false)
    }
    expect(isBranchTransitionAllowed('operational', 'opens_soon')).toBe(false)
    expect(isBranchTransitionAllowed('temporarily_closed', 'operational')).toBe(true)
  })
})

// @vitest-environment node
/************************************************************
 * Module Name  : state-transition-guards (live)
 * Scope        : Data Access — lifecycle guards from migration 0054
 *
 * Description  : Checks the lifecycle guards on a live database with
 *                synthetic rows at two throwaway branches:
 *                - public.state_transition_allowed() allows exactly the pairs
 *                  the migration lists, for every value of every status enum
 *                  (the migration's list is tied to the @rgss/business tables
 *                  by apps/admin/src/lib/api/state-transition-guards.test.ts);
 *                - each trigger lets the lifecycle's moves through, refuses
 *                  any other with check violation <machine>_status_transition,
 *                  and ignores an update that keeps the status.
 *
 * Notes        : Membership sessions are covered by
 *                membership-holds.integration.test.ts, which needs real holds.
 *                Everything written here is removed in one transaction in
 *                afterAll, then zero residue is proven.
 ************************************************************/
import { readdirSync, readFileSync } from 'node:fs'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '../index'
import { isLiveDbAvailable, queryRow, queryRows } from '../test/live-db'
import { findDriverError } from './driver-errors'

vi.setConfig({ testTimeout: 60_000 })

const LIVE = isLiveDbAvailable()
const RUN = Math.random().toString(36).slice(2, 8)
const PREFIX = `stg_it_${RUN}`
const BRANCH_A = `${PREFIX}_a`
const BRANCH_B = `${PREFIX}_b`
const OWNER = `${PREFIX}_owner`
const CUSTOMER = `${PREFIX}_cust`
// One active membership per customer: the second active one needs its own.
const CUSTOMER_2 = `${PREFIX}_cust2`
const STYLIST = `${PREFIX}_stylist`
const STYLIST_P = `${PREFIX}_stylist_p`
const TIER = `${PREFIX}_tier`

/** The status enum each machine guards. */
const ENUMS = {
  booking: 'booking_status',
  membership_session: 'booking_status',
  spa_membership: 'spa_membership_status',
  branch: 'branch_status',
  lead: 'lead_status',
  waitlist: 'waitlist_status',
  leave: 'leave_approval_status',
} as const

function committedPairs(): string[] {
  const dir = new URL('../../migrations/', import.meta.url)
  const name = readdirSync(dir).find((file) => file.endsWith('_state_transition_guards.sql'))
  if (!name) {
    throw new Error('No *_state_transition_guards.sql migration found')
  }
  const text = readFileSync(new URL(name, dir), 'utf8')
  return [...text.matchAll(/\('([a-z_]+)', '([a-z_]+)', '([a-z_]+)'\)/g)].map(
    ([, machine, from, to]) => `${machine}: ${from} -> ${to}`,
  )
}

/** 'accepted', or the constraint a refused write names. */
async function outcome(write: Promise<unknown>): Promise<string> {
  try {
    await write
  } catch (error) {
    const e = findDriverError(error, ['23514'])
    return typeof e?.constraint === 'string' ? e.constraint : String(error)
  }
  return 'accepted'
}

function move(
  table: 'booking' | 'spa_membership' | 'branch' | 'lead' | 'waitlist',
  id: string,
  to: string,
) {
  // waitlist has no updated_at column.
  const touched = table === 'waitlist' ? sql`` : sql`, updated_at = now()`
  return db.execute(
    sql`update ${sql.identifier(table)} set status = ${to}${touched} where id = ${id}`,
  )
}

async function statusOf(table: string, column: string, id: string): Promise<unknown> {
  const row = await queryRow<{ s: unknown }>(
    sql`select ${sql.identifier(column)}::text as s from ${sql.identifier(table)} where id = ${id}`,
  )
  return row?.s
}

function bookingAt(id: string, status: string, day: string, extra = sql``) {
  return sql`(${`${PREFIX}_${id}`}, ${`${PREFIX}_${id}`}, ${BRANCH_A}, ${CUSTOMER}, ${status}::booking_status,
    'salon', ${day}::date, '10:00', '11:00', 50000, 60 ${extra})`
}

describe.skipIf(!LIVE)('lifecycle guards against a live database', () => {
  beforeAll(async () => {
    const number = 9500 + Math.floor(Math.random() * 90)
    const service = await queryRow<{ id: string }>(sql`select id from service order by id limit 1`)
    if (!service) {
      throw new Error('The database has no service to point a waitlist entry at')
    }
    // One transaction: the deferred role checks see every relationship at commit.
    await db.batch([
      db.execute(sql`
        insert into "user" (id, name, email, email_verified, role)
        values (${OWNER}, 'ZZ Guards IT Owner', ${`${OWNER}@example.invalid`}, false, 'owner'),
               (${STYLIST}, 'ZZ Guards IT Stylist', ${`${STYLIST}@example.invalid`}, false, 'staff'),
               (${CUSTOMER}, 'ZZ Guards IT Customer', ${`${CUSTOMER}@example.invalid`}, false, 'customer'),
               (${CUSTOMER_2}, 'ZZ Guards IT Customer 2', ${`${CUSTOMER_2}@example.invalid`}, false, 'customer')`),
      db.execute(sql`
        insert into branch (id, number, code, name, address_line1, pincode, phone, display_order, owner_user_id)
        values (${BRANCH_A}, ${number}, ${`${PREFIX}_A`}, 'ZZ Guards IT A', 'Test', '560100', '0000000000', 990, ${OWNER}),
               (${BRANCH_B}, ${number + 1}, ${`${PREFIX}_B`}, 'ZZ Guards IT B', 'Test', '560100', '0000000000', 991, ${OWNER})`),
      db.execute(sql`
        insert into staff_profile (id, user_id, designation, is_active, role_witness, branch_id)
        values (${STYLIST_P}, ${STYLIST}, 'stylist', true, 'staff', ${BRANCH_A})`),
      db.execute(sql`
        insert into booking (id, booking_number, branch_id, customer_id, status, service_type,
                             booking_date, start_time, end_time, total_amount_paise,
                             total_duration_minutes)
        values ${bookingAt('pending', 'pending', '2099-04-01')},
               ${bookingAt('pending_no_show', 'pending', '2099-04-01')},
               ${bookingAt('confirmed', 'confirmed', '2099-04-01')},
               ${bookingAt('done', 'completed', '2099-04-02')},
               ${bookingAt('cancelled', 'cancelled', '2099-04-02')},
               ${bookingAt('missed', 'no_show', '2099-04-02')},
               ${bookingAt('rejected', 'rejected', '2099-04-02')}`),
      db.execute(sql`
        insert into booking (id, booking_number, branch_id, customer_id, status, service_type,
                             booking_date, start_time, end_time, total_amount_paise,
                             total_duration_minutes, started_at)
        values ${bookingAt('running', 'in_progress', '2099-04-03', sql`, now()`)}`),
      db.execute(sql`
        insert into spa_membership_tier (id, name, slug, default_hours_minutes, default_price_paise, default_validity_days, is_active)
        values (${TIER}, ${`ZZ Guards IT ${RUN}`}, ${TIER}, 600, 600000, 90, false)`),
      db.execute(sql`
        insert into spa_membership (id, membership_number, customer_id, tier_id, tier_name_snapshot,
                                    total_hours_minutes, price_paid_paise, starts_at, expires_at,
                                    created_by, status, selling_branch_id)
        values (${`${PREFIX}_m_expire`}, ${`${PREFIX}_M1`}, ${CUSTOMER}, ${TIER}, 'ZZ', 600, 600000,
                now() - interval '10 days', now() + interval '80 days', ${OWNER}, 'active', ${BRANCH_A}),
               (${`${PREFIX}_m_cancel`}, ${`${PREFIX}_M2`}, ${CUSTOMER_2}, ${TIER}, 'ZZ', 600, 600000,
                now() - interval '10 days', now() + interval '80 days', ${OWNER}, 'active', ${BRANCH_A}),
               (${`${PREFIX}_m_expired`}, ${`${PREFIX}_M3`}, ${CUSTOMER}, ${TIER}, 'ZZ', 600, 600000,
                now() - interval '100 days', now() - interval '10 days', ${OWNER}, 'expired', ${BRANCH_A}),
               (${`${PREFIX}_m_cancelled`}, ${`${PREFIX}_M4`}, ${CUSTOMER}, ${TIER}, 'ZZ', 600, 600000,
                now() - interval '10 days', now() + interval '80 days', ${OWNER}, 'cancelled', ${BRANCH_A})`),
      db.execute(sql`
        insert into lead (id, name, phone, status, source, branch_id)
        values (${`${PREFIX}_l_path`}, 'ZZ Lead', '9000000001', 'new', 'meta_ad', ${BRANCH_A}),
               (${`${PREFIX}_l_direct`}, 'ZZ Lead', '9000000002', 'new', 'meta_ad', ${BRANCH_A}),
               (${`${PREFIX}_l_won`}, 'ZZ Lead', '9000000003', 'won', 'meta_ad', ${BRANCH_A}),
               (${`${PREFIX}_l_lost`}, 'ZZ Lead', '9000000004', 'lost', 'meta_ad', ${BRANCH_A})`),
      db.execute(sql`
        insert into waitlist (id, customer_id, service_id, preferred_date, status, branch_id)
        values (${`${PREFIX}_w_path`}, ${CUSTOMER}, ${service.id}, '2099-05-02', 'waiting', ${BRANCH_A}),
               (${`${PREFIX}_w_cancel`}, ${CUSTOMER}, ${service.id}, '2099-05-02', 'waiting', ${BRANCH_A}),
               (${`${PREFIX}_w_booked`}, ${CUSTOMER}, ${service.id}, '2099-05-02', 'booked', ${BRANCH_A}),
               (${`${PREFIX}_w_expired`}, ${CUSTOMER}, ${service.id}, '2099-05-02', 'expired', ${BRANCH_A})`),
      db.execute(sql`
        insert into staff_time_off (id, staff_id, leave_type, date, approval_status)
        values (${`${PREFIX}_t_approve`}, ${STYLIST_P}, 'casual', '2099-06-01', 'pending'),
               (${`${PREFIX}_t_withdraw`}, ${STYLIST_P}, 'casual', '2099-06-02', 'pending'),
               (${`${PREFIX}_t_approved`}, ${STYLIST_P}, 'casual', '2099-06-03', 'approved'),
               (${`${PREFIX}_t_rejected`}, ${STYLIST_P}, 'casual', '2099-06-04', 'rejected')`),
    ])
  }, 90_000)

  afterAll(async () => {
    const like = `${PREFIX}%`
    await db.batch([
      db.execute(sql`delete from staff_time_off where id like ${like}`),
      db.execute(sql`delete from waitlist where id like ${like}`),
      db.execute(sql`delete from lead where id like ${like}`),
      db.execute(
        sql`delete from booking_status_log where booking_id in (select id from booking where id like ${like})`,
      ),
      db.execute(sql`delete from booking where id like ${like}`),
      db.execute(sql`delete from spa_membership where id like ${like}`),
      db.execute(sql`delete from spa_membership_tier where id = ${TIER}`),
      db.execute(sql`delete from staff_profile where user_id like ${like}`),
      db.execute(sql`delete from branch where id like ${like}`),
      db.execute(sql`delete from "user" where id like ${like}`),
    ])
    expect(
      await queryRow(sql`
        select (select count(*)::int from booking where id like ${like}) as bookings,
               (select count(*)::int from spa_membership where id like ${like}) as memberships,
               (select count(*)::int from spa_membership_tier where id = ${TIER}) as tiers,
               (select count(*)::int from lead where id like ${like}) as leads,
               (select count(*)::int from waitlist where id like ${like}) as waitlist,
               (select count(*)::int from staff_time_off where id like ${like}) as leave,
               (select count(*)::int from staff_profile where user_id like ${like}) as profiles,
               (select count(*)::int from branch where id like ${like}) as branches,
               (select count(*)::int from "user" where id like ${like}) as users`),
    ).toEqual({
      bookings: 0,
      memberships: 0,
      tiers: 0,
      leads: 0,
      waitlist: 0,
      leave: 0,
      profiles: 0,
      branches: 0,
      users: 0,
    })
  }, 90_000)

  it('allows exactly the committed pairs for every value of every status enum', async () => {
    const committed = committedPairs()
    for (const [machine, enumType] of Object.entries(ENUMS)) {
      const type = sql.raw(enumType)
      const rows = await queryRows<{ from_state: string; to_state: string }>(sql`
        select f.v as from_state, t.v as to_state
          from unnest(enum_range(null::${type})::text[]) as f(v)
         cross join unnest(enum_range(null::${type})::text[]) as t(v)
         where public.state_transition_allowed(${machine}, f.v, t.v)`)
      expect(rows.map((r) => `${machine}: ${r.from_state} -> ${r.to_state}`).sort()).toEqual(
        committed.filter((pair) => pair.startsWith(`${machine}: `)).sort(),
      )
    }
  })

  it('moves a salon booking along its lifecycle and refuses any other move', async () => {
    const id = (name: string) => `${PREFIX}_${name}`
    // Allowed: a pending request cancelled, a confirmed booking checked out without a start.
    expect(await outcome(move('booking', id('pending'), 'cancelled'))).toBe('accepted')
    expect(await outcome(move('booking', id('confirmed'), 'completed'))).toBe('accepted')
    // Refused: reopening an ended booking, ending one under way any other way.
    for (const [name, to] of [
      ['done', 'pending'],
      ['cancelled', 'confirmed'],
      ['missed', 'confirmed'],
      ['rejected', 'pending'],
      ['running', 'cancelled'],
      ['running', 'no_show'],
      ['pending_no_show', 'no_show'],
    ] as const) {
      expect({ name, to, outcome: await outcome(move('booking', id(name), to)) }).toEqual({
        name,
        to,
        outcome: 'booking_status_transition',
      })
    }
    // An update that keeps the status is not a move.
    expect(
      await outcome(
        db.execute(
          sql`update booking set status = 'completed', notes = 'kept' where id = ${id('done')}`,
        ),
      ),
    ).toBe('accepted')
    expect(await statusOf('booking', 'status', id('running'))).toBe('in_progress')
    expect(await statusOf('booking', 'status', id('pending_no_show'))).toBe('pending')
  })

  it('ends a membership once and never reopens it', async () => {
    const id = (name: string) => `${PREFIX}_${name}`
    expect(await outcome(move('spa_membership', id('m_expire'), 'expired'))).toBe('accepted')
    expect(await outcome(move('spa_membership', id('m_cancel'), 'cancelled'))).toBe('accepted')
    expect(await outcome(move('spa_membership', id('m_expired'), 'active'))).toBe(
      'spa_membership_status_transition',
    )
    expect(await outcome(move('spa_membership', id('m_cancelled'), 'active'))).toBe(
      'spa_membership_status_transition',
    )
    expect(await statusOf('spa_membership', 'status', id('m_expired'))).toBe('expired')
  })

  it('closes and reopens a branch, but never reopens a shut-down one', async () => {
    expect(
      await outcome(
        db.execute(sql`update branch set status = 'temporarily_closed',
          temporary_close_reason = 'Regression check', updated_at = now() where id = ${BRANCH_B}`),
      ),
    ).toBe('accepted')
    expect(await outcome(move('branch', BRANCH_B, 'operational'))).toBe('accepted')
    expect(await outcome(move('branch', BRANCH_B, 'opens_soon'))).toBe('branch_status_transition')
    expect(await outcome(move('branch', BRANCH_B, 'shutdown'))).toBe('accepted')
    for (const to of ['operational', 'temporarily_closed', 'opens_soon']) {
      expect({ to, outcome: await outcome(move('branch', BRANCH_B, to)) }).toEqual({
        to,
        outcome: 'branch_status_transition',
      })
    }
    expect(await statusOf('branch', 'status', BRANCH_B)).toBe('shutdown')
  })

  it('moves a lead through its pipeline, straight to booked too, and keeps won and lost final', async () => {
    const id = (name: string) => `${PREFIX}_${name}`
    for (const to of ['contacted', 'follow_up', 'booked', 'won']) {
      expect({ to, outcome: await outcome(move('lead', id('l_path'), to)) }).toEqual({
        to,
        outcome: 'accepted',
      })
    }
    expect(await outcome(move('lead', id('l_direct'), 'booked'))).toBe('accepted')
    expect(await outcome(move('lead', id('l_won'), 'new'))).toBe('lead_status_transition')
    expect(await outcome(move('lead', id('l_lost'), 'contacted'))).toBe('lead_status_transition')
    expect(await outcome(move('lead', id('l_path'), 'lost'))).toBe('lead_status_transition')
  })

  it('moves a waitlist entry to booked or cancelled, and keeps ended entries ended', async () => {
    const id = (name: string) => `${PREFIX}_${name}`
    expect(await outcome(move('waitlist', id('w_path'), 'notified'))).toBe('accepted')
    expect(await outcome(move('waitlist', id('w_path'), 'booked'))).toBe('accepted')
    expect(await outcome(move('waitlist', id('w_cancel'), 'cancelled'))).toBe('accepted')
    expect(await outcome(move('waitlist', id('w_booked'), 'waiting'))).toBe(
      'waitlist_status_transition',
    )
    expect(await outcome(move('waitlist', id('w_expired'), 'notified'))).toBe(
      'waitlist_status_transition',
    )
  })

  it('decides a leave request once', async () => {
    const decide = (name: string, to: string) =>
      outcome(
        db.execute(
          sql`update staff_time_off set approval_status = ${to}::leave_approval_status
               where id = ${`${PREFIX}_${name}`}`,
        ),
      )
    expect(await decide('t_approve', 'approved')).toBe('accepted')
    expect(await decide('t_withdraw', 'rejected')).toBe('accepted')
    expect(await decide('t_approved', 'pending')).toBe('leave_status_transition')
    expect(await decide('t_rejected', 'approved')).toBe('leave_status_transition')
  })
})

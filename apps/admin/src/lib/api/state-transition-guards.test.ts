// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs'
import {
  ALLOWED_LEAD_TRANSITIONS,
  ALLOWED_LEAVE_TRANSITIONS,
  BOOKING_STATUS_TRANSITIONS,
  BRANCH_STATUS_TRANSITIONS,
  MEMBERSHIP_SESSION_STATUS_TRANSITIONS,
  SPA_MEMBERSHIP_STATUS_TRANSITIONS,
  type TransitionTable,
  transitionPairs,
  WAITLIST_STATUS_TRANSITIONS,
} from '@rgss/business'
import { describe, expect, it } from 'vitest'

// The database guard (packages/db migration *_state_transition_guards.sql)
// lists every allowed move as ('machine', 'from', 'to'). It must allow exactly
// what the @rgss/business tables allow, or a route and the database disagree.
const MACHINES: Record<string, TransitionTable<string>> = {
  booking: BOOKING_STATUS_TRANSITIONS,
  membership_session: MEMBERSHIP_SESSION_STATUS_TRANSITIONS,
  spa_membership: SPA_MEMBERSHIP_STATUS_TRANSITIONS,
  branch: BRANCH_STATUS_TRANSITIONS,
  lead: ALLOWED_LEAD_TRANSITIONS,
  waitlist: WAITLIST_STATUS_TRANSITIONS,
  leave: ALLOWED_LEAVE_TRANSITIONS,
}

function migrationSql(): string {
  const dir = new URL('../../../../../packages/db/migrations/', import.meta.url)
  const name = readdirSync(dir).find((file: string) =>
    file.endsWith('_state_transition_guards.sql'),
  )
  if (!name) {
    throw new Error('No *_state_transition_guards.sql migration found')
  }
  return readFileSync(new URL(name, dir), 'utf8')
}

function sqlPairs(sql: string): string[] {
  return [...sql.matchAll(/\('([a-z_]+)', '([a-z_]+)', '([a-z_]+)'\)/g)].map(
    ([, machine, from, to]) => `${machine}: ${from} -> ${to}`,
  )
}

describe('state transition guards match the business tables', () => {
  it('allows exactly the moves the tables allow', () => {
    const expected = Object.entries(MACHINES).flatMap(([machine, table]) =>
      transitionPairs(table).map(([from, to]) => `${machine}: ${from} -> ${to}`),
    )
    expect(sqlPairs(migrationSql()).sort()).toEqual(expected.sort())
  })

  it('installs a trigger for every machine', () => {
    const sql = migrationSql()
    for (const machine of Object.keys(MACHINES)) {
      expect(sql).toContain(`refuse_illegal_state_transition('${machine}', `)
    }
  })
})

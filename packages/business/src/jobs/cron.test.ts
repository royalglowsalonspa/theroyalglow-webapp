import { describe, expect, it } from 'vitest'
import { CronExpressionError, cronOccurrences, parseCron } from './cron'

const at = (iso: string) => new Date(iso)
const iso = (dates: Date[]) => dates.map((date) => date.toISOString())

describe('cronOccurrences', () => {
  it('lists every quarter hour of a window, start included and end excluded', () => {
    expect(
      iso(cronOccurrences('*/15 * * * *', at('2026-12-01T10:00:00Z'), at('2026-12-01T11:00:00Z'))),
    ).toEqual([
      '2026-12-01T10:00:00.000Z',
      '2026-12-01T10:15:00.000Z',
      '2026-12-01T10:30:00.000Z',
      '2026-12-01T10:45:00.000Z',
    ])
  })

  it('rounds the start up to a whole minute', () => {
    expect(
      iso(cronOccurrences('*/15 * * * *', at('2026-12-01T10:00:30Z'), at('2026-12-01T10:31:00Z'))),
    ).toEqual(['2026-12-01T10:15:00.000Z', '2026-12-01T10:30:00.000Z'])
  })

  it('keeps an hour range: the staff overrun check runs from 02:00 to 16:45 UTC', () => {
    const day = cronOccurrences(
      '*/15 2-16 * * *',
      at('2026-12-01T00:00:00Z'),
      at('2026-12-02T00:00:00Z'),
    )
    expect(day).toHaveLength(60)
    expect(day[0]?.toISOString()).toBe('2026-12-01T02:00:00.000Z')
    expect(day.at(-1)?.toISOString()).toBe('2026-12-01T16:45:00.000Z')
  })

  it('runs a weekday job on that weekday only', () => {
    const week = cronOccurrences(
      '30 2 * * 1',
      at('2026-11-29T00:00:00Z'),
      at('2026-12-06T00:00:00Z'),
    )
    expect(iso(week)).toEqual(['2026-11-30T02:30:00.000Z'])
  })

  it('reads both 0 and 7 as Sunday', () => {
    const from = at('2026-11-29T00:00:00Z')
    const to = at('2026-12-06T00:00:00Z')
    expect(iso(cronOccurrences('0 21 * * 0', from, to))).toEqual(['2026-11-29T21:00:00.000Z'])
    expect(iso(cronOccurrences('0 21 * * 7', from, to))).toEqual(['2026-11-29T21:00:00.000Z'])
  })

  it('runs a monthly job on its day of the month', () => {
    const days = cronOccurrences(
      '30 19 1 * *',
      at('2026-11-28T00:00:00Z'),
      at('2026-12-05T00:00:00Z'),
    )
    expect(iso(days)).toEqual(['2026-12-01T19:30:00.000Z'])
  })

  it('honours the month field', () => {
    const from = at('2026-12-28T00:00:00Z')
    const to = at('2027-01-04T00:00:00Z')
    expect(iso(cronOccurrences('0 0 1 1 *', from, to))).toEqual(['2027-01-01T00:00:00.000Z'])
    expect(cronOccurrences('0 0 1 2 *', from, to)).toEqual([])
  })

  it('combines lists, ranges and stepped ranges', () => {
    const minutes = cronOccurrences(
      '5,10-12,40-50/5 * * * *',
      at('2026-12-01T10:00:00Z'),
      at('2026-12-01T11:00:00Z'),
    ).map((date) => date.getUTCMinutes())
    expect(minutes).toEqual([5, 10, 11, 12, 40, 45, 50])
  })

  it('returns nothing for an empty or reversed window', () => {
    const time = at('2026-12-01T10:00:00Z')
    expect(cronOccurrences('* * * * *', time, time)).toEqual([])
    expect(cronOccurrences('* * * * *', time, at('2026-12-01T09:00:00Z'))).toEqual([])
  })

  it('rejects invalid dates and windows longer than 7 days', () => {
    const time = at('2026-12-01T10:00:00Z')
    expect(() => cronOccurrences('* * * * *', new Date(Number.NaN), time)).toThrow(RangeError)
    expect(() => cronOccurrences('* * * * *', time, at('2026-12-09T10:00:00Z'))).toThrow(
      'at most 7 days',
    )
  })
})

describe('parseCron', () => {
  it('expands each field', () => {
    const schedule = parseCron(' 0,30  9-17/4 * * 1-5 ')
    expect([...schedule.minutes]).toEqual([0, 30])
    expect([...schedule.hours]).toEqual([9, 13, 17])
    expect(schedule.daysOfMonth.size).toBe(31)
    expect(schedule.months.size).toBe(12)
    expect([...schedule.daysOfWeek]).toEqual([1, 2, 3, 4, 5])
  })

  it.each([
    ['', '5 fields'],
    ['* * * *', '5 fields'],
    ['0 * * * * *', '5 fields'],
    ['@hourly', '5 fields'],
    ['CRON_TZ=Asia/Kolkata 0 9 * * *', '5 fields'],
    ['60 * * * *', 'outside 0-59'],
    ['* 24 * * *', 'outside 0-23'],
    ['* * 0 * *', 'outside 1-31'],
    ['* * * 13 *', 'outside 1-12'],
    ['* * * * 8', 'outside 0-7'],
    ['*/0 * * * *', 'not a step'],
    ['*/61 * * * *', 'not a step'],
    ['5/15 * * * *', 'steps from a single value'],
    ['*/5/2 * * * *', 'more than one step'],
    ['1-2-3 * * * *', 'not a range'],
    ['30-10 * * * *', 'ends before it starts'],
    ['1,,2 * * * *', 'not a number'],
    ['a * * * *', 'not a number'],
    ['? * * * *', 'not a number'],
    ['* * L * *', 'not a number'],
    ['* * * JAN *', 'not a number'],
    ['* * * * MON', 'not a number'],
    ['0 0 1 * 1', 'not both'],
    ['0 0 */2 * 1', 'not both'],
  ])('rejects %j (%s)', (expression, reason) => {
    expect(() => parseCron(expression)).toThrow(CronExpressionError)
    expect(() => parseCron(expression)).toThrow(reason)
  })
})

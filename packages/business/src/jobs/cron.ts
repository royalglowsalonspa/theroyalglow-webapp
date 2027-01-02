/************************************************************
 * Author       : KATABATHUNI BOSE
 * Date         : Created - 01-12-2026 & Updated - 01-12-2026
 *
 * Project      : theroyalglow-webapp
 * Module Name  : jobs/cron
 * Scope        : Business Logic — Background Jobs
 *
 * Description  : Reads the 5-field UTC cron expressions of the admin job
 *                schedules and lists the minutes an expression names within a
 *                time window. The hourly job dispatcher publishes each job at
 *                those minutes, so one QStash schedule runs every job.
 *
 * Responsibilities :
 * - Parse a cron expression into the values each field allows
 * - List the matching minutes in [from, to)
 *
 * Features / Functionality :
 * - parseCron, cronOccurrences, CronExpressionError
 *
 * Tech Stack   : TypeScript
 * Layer        : Business Logic
 *
 * Dependencies : None
 *
 * Notes        :
 * - Fields are minute, hour, day of month, month and day of week, in UTC.
 * - A field is a comma-separated list of `*`, `n` and `a-b`, where `*` and
 *   `a-b` may carry a `/step`. Day of week is 0-7; 0 and 7 are Sunday.
 * - Anything else is rejected rather than guessed: names, `?`, `L`, `W`, `#`,
 *   a step from a single value, macros, `CRON_TZ=` and a seconds field. So
 *   is restricting both the day of month and the day of week: cron then runs
 *   on either day, which is easy to misread as both.
 ************************************************************/

const MINUTE_MS = 60_000
/** The longest window `cronOccurrences` scans, minute by minute. */
const MAX_WINDOW_MS = 7 * 24 * 60 * MINUTE_MS

export class CronExpressionError extends Error {
  constructor(expression: string, reason: string) {
    super(`Unsupported cron expression "${expression}": ${reason}`)
    this.name = 'CronExpressionError'
  }
}

type Field = { readonly name: string; readonly min: number; readonly max: number }

const MINUTE: Field = { name: 'minute', min: 0, max: 59 }
const HOUR: Field = { name: 'hour', min: 0, max: 23 }
const DAY_OF_MONTH: Field = { name: 'day of month', min: 1, max: 31 }
const MONTH: Field = { name: 'month', min: 1, max: 12 }
const DAY_OF_WEEK: Field = { name: 'day of week', min: 0, max: 7 }

export type CronSchedule = {
  readonly minutes: ReadonlySet<number>
  readonly hours: ReadonlySet<number>
  readonly daysOfMonth: ReadonlySet<number>
  /** 1 is January. */
  readonly months: ReadonlySet<number>
  /** 0 is Sunday; a 7 in the expression is read as 0. */
  readonly daysOfWeek: ReadonlySet<number>
}

function readNumber(expression: string, text: string, field: Field): number {
  if (!/^\d{1,2}$/.test(text)) {
    throw new CronExpressionError(
      expression,
      `"${text}" is not a number in the ${field.name} field`,
    )
  }
  const value = Number(text)
  if (value < field.min || value > field.max) {
    throw new CronExpressionError(
      expression,
      `${value} is outside ${field.min}-${field.max} in the ${field.name} field`,
    )
  }
  return value
}

function readStep(expression: string, text: string, field: Field): number {
  const step = /^\d{1,2}$/.test(text) ? Number(text) : 0
  if (step < 1 || step > field.max - field.min + 1) {
    throw new CronExpressionError(expression, `"/${text}" is not a step in the ${field.name} field`)
  }
  return step
}

function parseField(expression: string, text: string, field: Field): Set<number> {
  const values = new Set<number>()
  for (const part of text.split(',')) {
    const [range = '', stepText, ...extra] = part.split('/')
    if (extra.length > 0) {
      throw new CronExpressionError(expression, `"${part}" has more than one step`)
    }
    let low = field.min
    let high = field.max
    if (range !== '*') {
      const bounds = range.split('-')
      if (bounds.length > 2) {
        throw new CronExpressionError(expression, `"${part}" is not a range`)
      }
      if (bounds.length === 1 && stepText !== undefined) {
        throw new CronExpressionError(
          expression,
          `"${part}" steps from a single value; write the range, as in "${range}-${field.max}/${stepText}"`,
        )
      }
      low = readNumber(expression, bounds[0] ?? '', field)
      high = readNumber(expression, bounds[1] ?? bounds[0] ?? '', field)
      if (low > high) {
        throw new CronExpressionError(expression, `"${part}" ends before it starts`)
      }
    }
    const step = stepText === undefined ? 1 : readStep(expression, stepText, field)
    for (let value = low; value <= high; value += step) values.add(value)
  }
  return values
}

/** The values each field of a 5-field UTC cron expression allows. */
export function parseCron(expression: string): CronSchedule {
  const fields = expression.trim().split(/\s+/)
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields
  if (
    fields.length !== 5 ||
    minute === undefined ||
    hour === undefined ||
    dayOfMonth === undefined ||
    month === undefined ||
    dayOfWeek === undefined
  ) {
    throw new CronExpressionError(
      expression,
      'expected 5 fields: minute, hour, day of month, month and day of week',
    )
  }
  if (dayOfMonth !== '*' && dayOfWeek !== '*') {
    throw new CronExpressionError(
      expression,
      'restrict the day of month or the day of week, not both',
    )
  }
  const daysOfWeek = parseField(expression, dayOfWeek, DAY_OF_WEEK)
  if (daysOfWeek.delete(7)) daysOfWeek.add(0)
  return {
    minutes: parseField(expression, minute, MINUTE),
    hours: parseField(expression, hour, HOUR),
    daysOfMonth: parseField(expression, dayOfMonth, DAY_OF_MONTH),
    months: parseField(expression, month, MONTH),
    daysOfWeek,
  }
}

function matches(schedule: CronSchedule, at: Date): boolean {
  return (
    schedule.minutes.has(at.getUTCMinutes()) &&
    schedule.hours.has(at.getUTCHours()) &&
    schedule.daysOfMonth.has(at.getUTCDate()) &&
    schedule.months.has(at.getUTCMonth() + 1) &&
    schedule.daysOfWeek.has(at.getUTCDay())
  )
}

/**
 * The minutes in [from, to) that `expression` names, earliest first. `from`
 * is rounded up to a whole minute. The window may span at most 7 days.
 */
export function cronOccurrences(expression: string, from: Date, to: Date): Date[] {
  const schedule = parseCron(expression)
  const start = Math.ceil(from.getTime() / MINUTE_MS) * MINUTE_MS
  const end = to.getTime()
  if (Number.isNaN(start) || Number.isNaN(end)) {
    throw new RangeError('cronOccurrences needs two valid dates')
  }
  if (end - start > MAX_WINDOW_MS) {
    throw new RangeError('cronOccurrences scans a window of at most 7 days')
  }
  const occurrences: Date[] = []
  for (let time = start; time < end; time += MINUTE_MS) {
    const at = new Date(time)
    if (matches(schedule, at)) occurrences.push(at)
  }
  return occurrences
}

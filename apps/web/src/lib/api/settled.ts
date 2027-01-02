/************************************************************
 * Author       : KATABATHUNI BOSE
 * Date         : Created - 05-12-2026 & Updated - 05-12-2026
 *
 * Project      : theroyalglow-webapp
 * Module Name  : lib/api/settled
 * Scope        : API — shared helper
 *
 * Description  : Start independent reads together, and surface each one's
 *                failure where the handler uses its result. A handler can
 *                then make one database round trip instead of several and
 *                still answer exactly as it did when the reads ran one after
 *                another: an earlier check's error comes first, and a later
 *                read's error is thrown only once the handler reaches it
 *                (#339).
 ************************************************************/

/** A read's outcome, holding its value or the error it failed with. */
export type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown }

/** The read's outcome, as a promise that never rejects. */
export function settle<T>(read: Promise<T>): Promise<Settled<T>> {
  return read.then(
    (value): Settled<T> => ({ ok: true, value }),
    (error: unknown): Settled<T> => ({ ok: false, error }),
  )
}

/** The read's value, or its error thrown here. */
export function unwrap<T>(outcome: Settled<T>): T {
  if (!outcome.ok) {
    throw outcome.error
  }
  return outcome.value
}

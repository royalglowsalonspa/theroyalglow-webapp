import { describe, expect, it } from 'vitest'
import { settle, unwrap } from './settled'

describe('settle and unwrap', () => {
  it('passes a value through', async () => {
    expect(unwrap(await settle(Promise.resolve(42)))).toBe(42)
  })

  it('keeps a failure until the result is used, then throws the same error', async () => {
    const failure = new Error('settings incomplete')
    const outcome = await settle(Promise.reject(failure))

    expect(outcome).toEqual({ ok: false, error: failure })
    expect(() => unwrap(outcome)).toThrow(failure)
  })

  it('never rejects, so reads started together all finish', async () => {
    const outcomes = await Promise.all([
      settle(Promise.reject(new Error('first'))),
      settle(Promise.resolve('second')),
    ])

    expect(outcomes.map((outcome) => outcome.ok)).toEqual([false, true])
  })
})

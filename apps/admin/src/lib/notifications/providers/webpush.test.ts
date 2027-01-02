// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const push = {
  setVapidDetails: vi.fn(),
  sendNotification: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ statusCode: 201 })),
}

const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/abc123'
const SUBSCRIPTION = { endpoint: ENDPOINT, p256dhKey: 'p256dh-key', authKey: 'auth-key' }
const PAYLOAD = { title: 'Booking confirmed', body: 'See you at 11:00', url: '/bookings/bk_1' }

/**
 * Load the provider against a stand-in web-push module. Each test registers
 * its own module (vi.doMock after vi.resetModules), so no test can reach the
 * real package and its key validation.
 */
async function provider(webPushModule: Record<string, unknown> = push) {
  vi.doMock('web-push', () => webPushModule)
  return import('./webpush')
}

describe('sendWebPush', () => {
  beforeEach(() => {
    vi.resetModules()
    push.setVapidDetails.mockReset()
    push.sendNotification.mockReset()
    push.sendNotification.mockResolvedValue({ statusCode: 201 })
    vi.stubEnv('VAPID_PRIVATE_KEY', 'private-key')
    vi.stubEnv('NEXT_PUBLIC_VAPID_PUBLIC_KEY', 'public-key')
    vi.stubEnv('VAPID_SUBJECT', 'mailto:ops@example.invalid')
  })

  afterEach(() => {
    vi.doUnmock('web-push')
    vi.unstubAllEnvs()
  })

  it('signs with the configured VAPID details and delivers the payload', async () => {
    const { sendWebPush } = await provider()
    expect(await sendWebPush([SUBSCRIPTION], PAYLOAD)).toEqual({ sent: 1, failed: 0 })
    expect(push.setVapidDetails).toHaveBeenCalledWith(
      'mailto:ops@example.invalid',
      'public-key',
      'private-key',
    )
    expect(push.sendNotification).toHaveBeenCalledWith(
      { endpoint: ENDPOINT, keys: { p256dh: 'p256dh-key', auth: 'auth-key' } },
      JSON.stringify(PAYLOAD),
    )
  })

  it('does nothing when the VAPID keys are not configured', async () => {
    vi.stubEnv('VAPID_PRIVATE_KEY', '')
    const { sendWebPush } = await provider()
    expect(await sendWebPush([SUBSCRIPTION], PAYLOAD)).toEqual({ sent: 0, failed: 0 })
    expect(push.sendNotification).not.toHaveBeenCalled()
  })

  it('counts every subscription as failed when the module lacks the push API', async () => {
    // What a broken install or bundle gives: a module without the push API.
    const { sendWebPush } = await provider({})
    expect(await sendWebPush([SUBSCRIPTION, SUBSCRIPTION], PAYLOAD)).toEqual({
      sent: 0,
      failed: 2,
    })
    expect(push.sendNotification).not.toHaveBeenCalled()
  })

  it('reports a gone subscription for pruning and keeps delivering to the rest', async () => {
    push.sendNotification
      .mockRejectedValueOnce(Object.assign(new Error('Gone'), { statusCode: 410 }))
      .mockResolvedValueOnce({ statusCode: 201 })
    const onGone = vi.fn(async (_endpoint: string) => {})
    const { sendWebPush } = await provider()
    const second = { ...SUBSCRIPTION, endpoint: `${ENDPOINT}-2` }
    expect(await sendWebPush([SUBSCRIPTION, second], PAYLOAD, onGone)).toEqual({
      sent: 1,
      failed: 1,
    })
    expect(onGone).toHaveBeenCalledWith(ENDPOINT)
  })

  it('does not prune a subscription after another kind of failure', async () => {
    push.sendNotification.mockRejectedValueOnce(
      Object.assign(new Error('Server error'), { statusCode: 500 }),
    )
    const onGone = vi.fn(async (_endpoint: string) => {})
    const { sendWebPush } = await provider()
    expect(await sendWebPush([SUBSCRIPTION], PAYLOAD, onGone)).toEqual({ sent: 0, failed: 1 })
    expect(onGone).not.toHaveBeenCalled()
  })

  it('rejects an endpoint outside the supported push services', async () => {
    const { sendWebPush } = await provider()
    const unsupported = { ...SUBSCRIPTION, endpoint: 'http://localhost:1234/push' }
    expect(await sendWebPush([unsupported], PAYLOAD)).toEqual({ sent: 0, failed: 1 })
    expect(push.sendNotification).not.toHaveBeenCalled()
  })
})

/************************************************************
 * Author       : KATABATHUNI BOSE
 * Date         : Created - 04-06-2026 & Updated - 04-06-2026
 *
 * Project      : theroyalglow-webapp
 * Module Name  : webpush (admin)
 * Scope        : Notifications — Web Push
 *
 * Description  : Web Push delivery provider using VAPID auth. Sends push
 *                notifications and prunes dead subscriptions. Ported verbatim
 *                from apps/web.
 *
 * Responsibilities :
 * - Send push notifications to active subscriptions via VAPID
 * - No-op when VAPID keys are not configured
 * - Prune gone (404/410) subscriptions via onGone callback
 * - Never throw to caller (catch all errors, return result)
 *
 * Features / Functionality :
 * - sendWebPush(subscriptions, payload, onGone) — multi-sub delivery
 * - Per-subscription error isolation (one failure doesn't stop loop)
 * - WebPushResult with sent/failed counts
 *
 * Tech Stack   : TypeScript, web-push (optional)
 * Layer        : API Infrastructure
 *
 * Dependencies : @rgss/logger, web-push (optional)
 *
 * Notes        : Reads process.env directly for graceful degradation
 ************************************************************/

import { createLogger } from '@rgss/logger'
import { normalizeWebPushEndpoint } from '@rgss/types'

// Web Push delivery provider. Sends a payload to a set of the recipient's
// active push subscriptions using VAPID auth.
//
// We read VAPID config straight from `process.env` (NOT from `@/env`) on
// purpose: `env.ts` types these keys as required and would fail build-time
// validation when they are absent. Reading `process.env` directly behind a
// truthy guard lets the app build and run with no provider keys configured.
//
// `web-push` is a declared admin dependency, loaded on the first send so pages
// that never push don't load it. It used to be imported through a non-literal
// specifier as an "optional" module and was never installed, so the bundler
// left it out and every push failed silently (#193). The literal specifier
// below lets the bundler include it in the server function; when VAPID keys are
// configured and the module still can't load, that is an error, not a no-op.
// This helper NEVER throws to its caller: a per-send failure is caught, counted
// as `failed`, and (when the subscription is gone) reported via the optional
// `onGone` callback so the caller can prune it.

const logger = createLogger({
  service: 'admin:notifications:webpush',
  environment: process.env.NODE_ENV ?? 'development',
})

const DEFAULT_SUBJECT = 'mailto:contact@theroyalglow.in'

export type WebPushSubscription = {
  endpoint: string
  p256dhKey: string
  authKey: string
}

export type WebPushPayload = {
  title: string
  body: string
  url?: string
}

export type WebPushResult = {
  sent: number
  failed: number
}

// The slice of the `web-push` module surface we rely on. Modeled locally because
// web-push 4 ships no type declarations; resolveWebPush checks it at runtime.
type PushSubscriptionShape = {
  endpoint: string
  keys: { p256dh: string; auth: string }
}

type WebPushModule = {
  setVapidDetails(subject: string, publicKey: string, privateKey: string): void
  sendNotification(subscription: PushSubscriptionShape, payload: string): Promise<unknown>
}

function resolveWebPush(mod: unknown): WebPushModule | null {
  if (typeof mod !== 'object' || mod === null) {
    return null
  }
  const candidate = mod as {
    setVapidDetails?: unknown
    sendNotification?: unknown
    default?: { setVapidDetails?: unknown; sendNotification?: unknown }
  }
  if (
    typeof candidate.setVapidDetails === 'function' &&
    typeof candidate.sendNotification === 'function'
  ) {
    return candidate as unknown as WebPushModule
  }
  if (
    candidate.default &&
    typeof candidate.default.setVapidDetails === 'function' &&
    typeof candidate.default.sendNotification === 'function'
  ) {
    return candidate.default as unknown as WebPushModule
  }
  return null
}

// Load web-push once it is needed. A load failure (a broken install or bundle)
// resolves to null so delivery degrades to "failed" instead of throwing.
async function loadWebPush(): Promise<WebPushModule | null> {
  const mod: unknown = await import('web-push').catch(() => null)
  return resolveWebPush(mod)
}

// A 404/410 from the push service means the subscription is permanently gone
// (the browser dropped it) and the caller should deactivate it.
function isGoneError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false
  }
  const statusCode = (error as { statusCode?: unknown }).statusCode
  return statusCode === 404 || statusCode === 410
}

export async function sendWebPush(
  subscriptions: WebPushSubscription[],
  payload: WebPushPayload,
  onGone?: (endpoint: string) => Promise<void>,
): Promise<WebPushResult> {
  const privateKey = process.env.VAPID_PRIVATE_KEY
  const publicKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY
  const subject = process.env.VAPID_SUBJECT ?? DEFAULT_SUBJECT

  // Not configured → no-op. Nothing was sent.
  if (!(privateKey && publicKey)) {
    logger.info('sendWebPush skipped (VAPID keys not configured)', {
      subscriptions: subscriptions.length,
    })
    return { sent: 0, failed: 0 }
  }

  if (subscriptions.length === 0) {
    return { sent: 0, failed: 0 }
  }

  try {
    const webpush = await loadWebPush()
    if (!webpush) {
      // Keys are configured, so push is expected to work: say so loudly.
      logger.error('web-push module unavailable; push not delivered', {
        subscriptions: subscriptions.length,
      })
      return { sent: 0, failed: subscriptions.length }
    }

    webpush.setVapidDetails(subject, publicKey, privateKey)

    const serialized = JSON.stringify(payload)
    let sent = 0
    let failed = 0

    for (const sub of subscriptions) {
      const endpoint = normalizeWebPushEndpoint(sub.endpoint)
      if (!endpoint) {
        failed += 1
        logger.warn('ignored unsupported Web Push endpoint')
        continue
      }
      try {
        await webpush.sendNotification(
          {
            endpoint,
            keys: { p256dh: sub.p256dhKey, auth: sub.authKey },
          },
          serialized,
        )
        sent += 1
      } catch (error) {
        failed += 1
        if (isGoneError(error) && onGone) {
          // Prune the dead subscription; pruning failures must not break the loop.
          await onGone(sub.endpoint).catch((pruneError) => {
            logger.warn('failed to prune gone push subscription', {
              error: pruneError instanceof Error ? pruneError.message : String(pruneError),
            })
          })
        } else {
          logger.warn('web push send failed', {
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
    }

    return { sent, failed }
  } catch (error) {
    // Never throw to the caller.
    logger.error('sendWebPush failed', {
      error: error instanceof Error ? error.message : String(error),
    })
    return { sent: 0, failed: subscriptions.length }
  }
}

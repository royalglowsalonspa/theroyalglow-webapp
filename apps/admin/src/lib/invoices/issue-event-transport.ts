import { signRequest } from '@rgss/business'
import {
  type INVOICE_BRANCH_SETTLEMENT_PATH,
  type INVOICE_CHECKOUT_COLLECTIONS_PATH,
  INVOICE_ISSUE_EVENT_PATH,
  type INVOICE_ORIGINAL_ARCHIVE_PATH,
  type INVOICE_RECONCILIATION_PATH,
  type INVOICE_RECOVERY_PATH,
  type INVOICE_SOURCE_COVERAGE_PATH,
} from '@rgss/types'
import { z } from 'zod'
import { enqueueJob } from '@/lib/jobs/enqueue'

const credentials = z.object({
  source: z.string().trim().min(1).max(32),
  secret: z.string().min(32),
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
})

export function readInvoiceEventsConfig() {
  const target = process.env.INVOICE_EVENTS_URL?.trim()
  if (!target) return { status: 'disabled' as const }
  const endpoint = URL.parse(target)
  const config = credentials.safeParse({
    source: process.env.INVOICE_EVENTS_SOURCE,
    secret: process.env.INVOICE_EVENTS_SECRET,
    clientId: process.env.INVOICE_EVENTS_ACCESS_CLIENT_ID,
    clientSecret: process.env.INVOICE_EVENTS_ACCESS_CLIENT_SECRET,
  })
  if (
    !config.success ||
    endpoint?.protocol !== 'https:' ||
    endpoint.pathname !== INVOICE_ISSUE_EVENT_PATH ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  ) {
    return { status: 'invalid' as const }
  }
  return { status: 'ready' as const, endpoint, ...config.data }
}

export type InvoiceEventsConfig = Extract<
  ReturnType<typeof readInvoiceEventsConfig>,
  { status: 'ready' }
>

/**
 * Lets the issuing statement hand the invoice email to the invoice portal.
 * The statement checks the branch's own setting (Users & Roles → Invoice
 * portal, Developer only); without a configured publisher, Admin keeps
 * emailing every invoice.
 */
export function selectAutomaticInvoiceDelivery(): { source: string } | undefined {
  const config = readInvoiceEventsConfig()
  return config.status === 'ready' ? { source: config.source } : undefined
}

/**
 * Ask for an immediate push of newly issued invoices to the invoice portal.
 * Best-effort: QStash runs the signed job and retries it, and the 15-minute
 * schedule covers a lost request.
 */
export async function queueInvoicePublish(): Promise<void> {
  if (readInvoiceEventsConfig().status !== 'ready') return
  await enqueueJob('/api/jobs/invoice-outbox', { reason: 'issued' }, 0)
}

export async function requestInvoiceWorker(
  config: InvoiceEventsConfig,
  path:
    | typeof INVOICE_ISSUE_EVENT_PATH
    | typeof INVOICE_ORIGINAL_ARCHIVE_PATH
    | typeof INVOICE_BRANCH_SETTLEMENT_PATH
    | typeof INVOICE_CHECKOUT_COLLECTIONS_PATH
    | typeof INVOICE_RECONCILIATION_PATH
    | typeof INVOICE_RECOVERY_PATH
    | typeof INVOICE_SOURCE_COVERAGE_PATH,
  body: string,
): Promise<Response> {
  const timestamp = Date.now()
  return fetch(new URL(path, config.endpoint), {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(8_000),
    headers: {
      'content-type': 'application/json',
      'cf-access-client-id': config.clientId,
      'cf-access-client-secret': config.clientSecret,
      'x-rgss-timestamp': String(timestamp),
      'x-rgss-signature': await signRequest({ secret: config.secret, timestamp, body }),
    },
    body,
  })
}

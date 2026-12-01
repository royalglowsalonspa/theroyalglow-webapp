/************************************************************
 * Module Name  : invoices/staff-roster (admin)
 * Scope        : Integration — invoice portal access (invoice.theroyalglow.in)
 *
 * Description  : Admin is the only place invoice portal access is managed.
 *                This publishes the complete access list (branches, Owners,
 *                Managers, chartered accountants, the Developer) to the
 *                invoice portal as a signed snapshot, which it applies whole.
 *
 * Responsibilities :
 * - readInvoiceRosterConfig()        → disabled | invalid | ready
 * - publishInvoiceStaffRoster(config) → delivered | failed (never throws)
 * - queueInvoiceAccessSync()          → best-effort immediate publish after a
 *                                       role or accountant change
 *
 * Notes        : The 15-minute job is the backstop: a missed immediate sync is
 *                corrected on the next run. Identities never reach the logs.
 ************************************************************/

import { buildInvoiceStaffRoster, signRequest } from '@rgss/business'
import { readInvoiceStaffRoster } from '@rgss/db/queries'
import { createLogger } from '@rgss/logger'
import { INVOICE_STAFF_ROSTER_MAX_BYTES, invoiceStaffRosterSchema } from '@rgss/types'
import { z } from 'zod'
import { enqueueJob } from '@/lib/jobs/enqueue'

export const INVOICE_ROSTER_PATH = '/internal/v1/staff-roster'
export const INVOICE_ROSTER_JOB = '/api/jobs/invoice-staff-roster'

const logger = createLogger({
  service: 'admin:invoice-staff-roster',
  environment: process.env.NODE_ENV ?? 'development',
})

const credentials = z.object({
  source: z.string().trim().min(1).max(32),
  secret: z.string().min(32),
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
})

export function readInvoiceRosterConfig() {
  const target = process.env.INVOICE_ROSTER_URL?.trim()
  if (!target) return { status: 'disabled' as const }
  const endpoint = URL.parse(target)
  const parsed = credentials.safeParse({
    source: process.env.INVOICE_ROSTER_SOURCE,
    secret: process.env.INVOICE_ROSTER_SECRET,
    clientId: process.env.INVOICE_ROSTER_ACCESS_CLIENT_ID,
    clientSecret: process.env.INVOICE_ROSTER_ACCESS_CLIENT_SECRET,
  })
  if (
    !parsed.success ||
    endpoint?.protocol !== 'https:' ||
    endpoint.pathname !== INVOICE_ROSTER_PATH ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  ) {
    return { status: 'invalid' as const }
  }
  return { status: 'ready' as const, endpoint, ...parsed.data }
}

export type InvoiceRosterConfig = Extract<
  ReturnType<typeof readInvoiceRosterConfig>,
  { status: 'ready' }
>

export type RosterPublishResult =
  | { status: 'delivered'; branches: number; assignments: number }
  | { status: 'failed'; reason: 'invalid_roster' | 'too_large' | 'rejected' | 'unreachable' }

export async function publishInvoiceStaffRoster(
  config: InvoiceRosterConfig,
): Promise<RosterPublishResult> {
  let body: string
  let counts: { branches: number; assignments: number }
  try {
    const source = await readInvoiceStaffRoster()
    const revision = Number(source.revision)
    const roster = invoiceStaffRosterSchema.safeParse(
      buildInvoiceStaffRoster({ ...source, source: config.source, revision }),
    )
    if (!roster.success) {
      logger.error('Invoice roster data did not match the snapshot contract')
      return { status: 'failed', reason: 'invalid_roster' }
    }
    body = JSON.stringify(roster.data)
    counts = { branches: roster.data.branches.length, assignments: roster.data.assignments.length }
  } catch {
    logger.error('Invoice roster could not be read')
    return { status: 'failed', reason: 'unreachable' }
  }
  if (Buffer.byteLength(body) > INVOICE_STAFF_ROSTER_MAX_BYTES) {
    logger.error('Invoice roster exceeds the signed endpoint body limit')
    return { status: 'failed', reason: 'too_large' }
  }

  try {
    const timestamp = Date.now()
    const response = await fetch(config.endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: {
        'content-type': 'application/json',
        'cf-access-client-id': config.clientId,
        'cf-access-client-secret': config.clientSecret,
        'x-rgss-timestamp': String(timestamp),
        'x-rgss-signature': await signRequest({ secret: config.secret, timestamp, body }),
      },
      body,
    })
    await response.body?.cancel()
    // 204: a newer roster already arrived, or this exact one was applied.
    if (response.status === 201 || response.status === 204) {
      return { status: 'delivered', ...counts }
    }
    logger.warn('Invoice roster publisher received an unexpected response', {
      status: response.status,
    })
    return { status: 'failed', reason: 'rejected' }
  } catch {
    // Provider errors can contain request details. Keep identities and secrets out of logs.
    logger.error('Invoice roster publisher failed')
    return { status: 'failed', reason: 'unreachable' }
  }
}

/**
 * Ask for an immediate roster publish after a change to who may use the
 * invoice portal. Best-effort and quick: QStash runs the signed job (and
 * retries it); the 15-minute schedule covers a lost request.
 */
export async function queueInvoiceAccessSync(): Promise<void> {
  if (readInvoiceRosterConfig().status === 'disabled') return
  await enqueueJob(INVOICE_ROSTER_JOB, { reason: 'access-change' }, 0)
}

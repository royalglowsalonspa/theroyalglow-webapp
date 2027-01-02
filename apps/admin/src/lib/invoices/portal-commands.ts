/************************************************************
 * Module Name  : invoices/portal-commands (admin)
 * Scope        : Integration — requests the invoice portal signs to Admin
 *
 * Description  : The invoice portal (invoice.theroyalglow.in) asks Admin to
 *                issue credit notes (finance-platform design SM-5). Each
 *                request is HMAC-SHA256 signed over `${timestamp}.${body}`
 *                with INVOICE_COMMANDS_SECRET, like Admin's own events to the
 *                portal, and names the portal's billing source.
 *
 * Responsibilities :
 * - readPortalCommandsConfig() → disabled | ready
 * - verifyPortalCommand(request, config) → the raw body, verified, or an
 *   AppError (401 bad signature, 413 too large, 503 not configured)
 *
 * Notes        : Routes under /api/invoice-portal are outside the session
 *                middleware (the portal has no Admin session), so this check
 *                comes before anything else they do.
 ************************************************************/
import { verifyRequest } from '@rgss/business'
import { AppError, ERROR_CODES } from '@rgss/errors'
import { z } from 'zod'

const credentials = z.object({
  source: z.string().trim().min(1).max(32),
  secret: z.string().min(32),
})

export type PortalCommandsConfig = z.infer<typeof credentials>

export function readPortalCommandsConfig(): PortalCommandsConfig | null {
  const parsed = credentials.safeParse({
    source: process.env.INVOICE_COMMANDS_SOURCE,
    secret: process.env.INVOICE_COMMANDS_SECRET,
  })
  return parsed.success ? parsed.data : null
}

const REFUSAL_CODES = {
  401: ERROR_CODES.UNAUTHENTICATED,
  413: ERROR_CODES.VALIDATION_ERROR,
  503: ERROR_CODES.SERVICE_UNAVAILABLE,
} as const

function refusal(statusCode: keyof typeof REFUSAL_CODES, message: string) {
  return new AppError({
    code: REFUSAL_CODES[statusCode],
    message,
    statusCode,
    retryable: statusCode === 503,
  })
}

/** The verified raw body of a signed portal request. Read before anything else. */
export async function verifyPortalCommand(
  request: Request,
  config: PortalCommandsConfig | null,
  maxBytes: number,
): Promise<string> {
  if (!config) throw refusal(503, 'Invoice portal requests are not configured.')
  const signature = request.headers.get('x-rgss-signature') ?? ''
  const timestamp = request.headers.get('x-rgss-timestamp') ?? ''
  if (!/^[a-f0-9]{64}$/.test(signature) || !/^\d{13}$/.test(timestamp)) {
    throw refusal(401, 'A signed invoice portal request is required.')
  }
  const declared = Number(request.headers.get('content-length') ?? 0)
  if (declared > maxBytes) throw refusal(413, 'The request is too large.')
  const bytes = new Uint8Array(await request.arrayBuffer())
  if (bytes.byteLength > maxBytes) throw refusal(413, 'The request is too large.')
  let body: string
  try {
    body = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw refusal(401, 'A signed invoice portal request is required.')
  }
  const valid = await verifyRequest({
    secret: config.secret,
    body,
    timestamp: Number(timestamp),
    signature,
  })
  if (!valid) throw refusal(401, 'A signed invoice portal request is required.')
  return body
}

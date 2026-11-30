import { signRequest } from '@rgss/business'
import { env } from '@/env'

/** The branch-authorized download path stored for an invoice in private R2. */
export function invoicePdfDownloadPath(invoiceId: string): string {
  return `/api/billing/${encodeURIComponent(invoiceId)}/pdf`
}

export function isInvoiceWorkerHost(hostname?: string): boolean {
  return hostname === 'invoice.theroyalglow.in' || hostname === 'invoice-staging.theroyalglow.in'
}

export async function requestInvoicePdf(
  serviceUrl: string,
  secret: string,
  path: '/v1/invoices' | '/v1/invoices/download',
  body: string,
): Promise<Response> {
  const renderer = URL.parse(serviceUrl)
  const workerHost = isInvoiceWorkerHost(renderer?.hostname)
  const clientId = env.INVOICE_PDF_ACCESS_CLIENT_ID
  const clientSecret = env.INVOICE_PDF_ACCESS_CLIENT_SECRET
  const validWorkerUrl =
    workerHost &&
    renderer?.protocol === 'https:' &&
    !renderer.port &&
    (serviceUrl === renderer.origin || serviceUrl === `${renderer.origin}/`)
  if (
    workerHost
      ? !validWorkerUrl || !clientId || !clientSecret || secret.length < 32
      : clientId || clientSecret
  ) {
    throw new Error('Invalid PDF renderer Access configuration')
  }

  const timestamp = Date.now()
  const signature = await signRequest({ secret, body, timestamp })
  return fetch(`${serviceUrl.replace(/\/+$/, '')}${path}`, {
    method: 'POST',
    body,
    headers: {
      'content-type': 'application/json',
      'x-rgss-timestamp': String(timestamp),
      'x-rgss-signature': signature,
      ...(validWorkerUrl && clientId && clientSecret
        ? { 'cf-access-client-id': clientId, 'cf-access-client-secret': clientSecret }
        : {}),
    },
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  })
}

export function requestStoredInvoicePdf(
  serviceUrl: string,
  secret: string,
  invoiceNumber: string,
  issuedAt: string,
): Promise<Response> {
  return requestInvoicePdf(
    serviceUrl,
    secret,
    '/v1/invoices/download',
    JSON.stringify({ invoiceNumber, issuedAt }),
  )
}

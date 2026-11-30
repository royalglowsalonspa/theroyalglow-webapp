import { invoicePdfObjectKey } from '@rgss/business'
import {
  INVOICE_ISSUE_EVENT_MAX_BYTES,
  invoicePdfDownloadSchema,
  invoicePdfPayloadSchema,
} from '@rgss/types'
import type { InvoiceEnv } from './env'
import { signedBody } from './signed-body'

export async function serveLegacyPdf(
  request: Request,
  env: InvoiceEnv,
  download = false,
): Promise<Response> {
  const raw = await signedBody(request, env.INVOICE_PDF_HMAC_SECRET, INVOICE_ISSUE_EVENT_MAX_BYTES)
  if (typeof raw !== 'string') return raw
  let input: unknown
  try {
    input = JSON.parse(raw)
  } catch {
    return new Response(null, { status: 400 })
  }

  if (download) {
    const parsed = invoicePdfDownloadSchema.safeParse(input)
    if (!parsed.success) return new Response(null, { status: 400 })
    const pdf = await env.FILES.get(
      invoicePdfObjectKey(parsed.data.invoiceNumber, parsed.data.issuedAt),
    )
    if (!pdf) return new Response(null, { status: 404 })
    return new Response(pdf.body, { headers: { 'content-type': 'application/pdf' } })
  }

  const parsed = invoicePdfPayloadSchema.safeParse(input)
  if (!parsed.success) return new Response(null, { status: 400 })
  const key = invoicePdfObjectKey(parsed.data.invoiceNumber, parsed.data.issuedAt)
  return env.PDF.getByName(key).renderLegacy(key, parsed.data)
}

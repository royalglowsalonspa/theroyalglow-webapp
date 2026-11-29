import { randomUUID } from 'node:crypto'
import { hasCompleteInvoicePdf, invoicePdfObjectKey, signRequest } from '@rgss/business'
import { invoicePdfPayloadSchema, invoicePdfResultSchema } from '@rgss/types'
import { z } from 'zod'
import { stagingHost } from './staging-config.mjs'

const origin = `https://${stagingHost}`
const renderPath = '/v1/invoices'
const downloadPath = `${renderPath}/download`
const timeout = 10_000
const headerValue = z.string().regex(/^[\x21-\x7e]{1,512}$/)
const credentials = z.object({
  INVOICE_STAGING_PDF_HMAC_SECRET: z.string().min(32),
  INVOICE_STAGING_PDF_ACCESS_CLIENT_ID: headerValue,
  INVOICE_STAGING_PDF_ACCESS_CLIENT_SECRET: headerValue,
})

export async function runStagingRendererSmoke(env, fetcher = fetch) {
  const settings = credentials.safeParse(env)
  if (!settings.success) throw new Error('Set the dedicated staging renderer credentials.')
  const cutoff = z.iso.datetime().safeParse(env.INVOICE_STAGING_PDF_RENDER_FROM)
  const now = Date.now()
  if (!cutoff.success || Date.parse(cutoff.data) > now) {
    throw new Error('Set INVOICE_STAGING_PDF_RENDER_FROM to the deployed UTC cutoff.')
  }
  const { INVOICE_STAGING_PDF_HMAC_SECRET: secret } = settings.data
  const access = {
    'cf-access-client-id': settings.data.INVOICE_STAGING_PDF_ACCESS_CLIENT_ID,
    'cf-access-client-secret': settings.data.INVOICE_STAGING_PDF_ACCESS_CLIENT_SECRET,
  }
  const wrongAccess = { ...access, 'cf-access-client-secret': 'wrong-staging-renderer-secret' }
  const fixture = invoicePdfPayloadSchema.parse({
    invoiceNumber: `STAGE-RENDER/${randomUUID()}`,
    issuedAt: new Date(now).toISOString(),
    templateVersion: 'v2',
    invoiceType: 'service',
    taxReviewStatus: 'provisional',
    paymentMethod: 'cash',
    paymentTenders: [
      { method: 'cash', amountPaise: 20000 },
      { method: 'upi', amountPaise: 40000 },
    ],
    seller: { name: 'Synthetic renderer fixture', addressLines: ['Synthetic address'] },
    customer: { name: 'Synthetic customer' },
    items: Array.from({ length: 60 }, (_, index) => ({
      name: `Synthetic service ${index + 1}`,
      quantity: 1,
      unitPricePaise: 1000,
      totalPricePaise: 1000,
    })),
    totals: {
      subtotalPaise: 60000,
      discountPaise: 0,
      taxableValuePaise: 60000,
      gstPaise: 0,
      cgstPaise: 0,
      sgstPaise: 0,
      totalPaise: 60000,
    },
  })
  const before = {
    ...fixture,
    invoiceNumber: `${fixture.invoiceNumber}-BEFORE`,
    issuedAt: new Date(Date.parse(cutoff.data) - 1).toISOString(),
  }
  const lookup = ({ invoiceNumber, issuedAt }) => ({ invoiceNumber, issuedAt })
  const objectKey = invoicePdfObjectKey(fixture.invoiceNumber, fixture.issuedAt)

  async function request(path, step, status, init) {
    const response = await fetcher(origin + path, {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeout),
    }).catch(() => {
      throw new Error(`${step} failed to reach the staging Worker within 10 seconds.`)
    })
    if (response.status === status && status !== 403) return response
    const edgeResponse = response.headers.get('cache-control') !== 'private, no-store'
    if (
      status === 403 &&
      edgeResponse &&
      (response.status === 403 ||
        (response.status === 401 && response.headers.get('content-type')?.startsWith('text/html')))
    )
      return response
    const login = URL.parse(response.headers.get('location') ?? '', origin)
    if (
      status === 403 &&
      [302, 303, 307, 308].includes(response.status) &&
      login?.origin === 'https://theroyalglow.cloudflareaccess.com' &&
      login.pathname.startsWith('/cdn-cgi/access/login/')
    )
      return response
    await response.body?.cancel().catch(() => undefined)
    throw new Error(`${step} on ${path} returned HTTP ${response.status}.`)
  }

  async function post(path, step, status, input, headers = access, valid = true) {
    const timestamp = Date.now()
    const body = JSON.stringify(input)
    const signature = valid ? await signRequest({ secret, body, timestamp }) : '0'.repeat(64)
    const response = await request(path, step, status, {
      method: 'POST',
      body,
      headers: {
        ...headers,
        'content-type': 'application/json',
        'x-rgss-timestamp': String(timestamp),
        'x-rgss-signature': signature,
      },
    })
    if (status !== 200) await response.body?.cancel().catch(() => undefined)
    return response
  }

  for (const path of [renderPath, downloadPath]) {
    await post(path, 'Missing Access token', 403, lookup(fixture), {})
    await post(path, 'Wrong Access token', 403, lookup(fixture), wrongAccess)
  }
  for (const [method, path] of [
    ['GET', '/portal/home'],
    ['POST', '/internal/v1/invoice-events'],
    ['POST', '/internal/v1/staff-roster'],
    ['POST', `${renderPath}/unlisted`],
    ['POST', `${downloadPath}/unlisted`],
  ]) {
    const denied = await request(path, 'Out-of-scope renderer token', 403, {
      method,
      headers: access,
    })
    await denied.body?.cancel().catch(() => undefined)
  }
  const rejectedHmac = await post(renderPath, 'Invalid HMAC', 401, lookup(fixture), access, false)
  if (rejectedHmac.headers.get('cache-control') !== 'private, no-store')
    throw new Error('Invalid HMAC must be rejected by the staging Worker.')
  await post(renderPath, 'Pre-cutover render', 409, before)
  await post(downloadPath, 'Pre-cutover download', 404, lookup(before))
  await post(downloadPath, 'Fresh key lookup', 404, lookup(fixture))

  async function render(reused) {
    const start = performance.now()
    const response = await post(renderPath, 'Signed renderer', 200, fixture)
    const result = invoicePdfResultSchema.safeParse(await response.json().catch(() => null))
    const ms = Math.round(performance.now() - start)
    if (
      !result.success ||
      !('pdfObjectKey' in result.data) ||
      result.data.pdfObjectKey !== objectKey ||
      result.data.invoiceNumber !== fixture.invoiceNumber ||
      result.data.reused !== reused ||
      ms > timeout
    ) {
      throw new Error(
        'Signed staging renderer did not return the expected result within 10 seconds.',
      )
    }
    const bytes = Buffer.from(result.data.pdfBase64, 'base64')
    if (!hasCompleteInvoicePdf(bytes))
      throw new Error('Signed renderer returned an incomplete PDF.')
    return { bytes, ms }
  }

  const cold = await render(false)
  const replay = await render(true)
  const download = await post(downloadPath, 'Signed download', 200, lookup(fixture))
  const bytes = Buffer.from(await download.arrayBuffer())
  if (
    download.headers.get('content-type') !== 'application/pdf' ||
    download.headers.get('cache-control') !== 'private, no-store' ||
    !cold.bytes.equals(replay.bytes) ||
    !cold.bytes.equals(bytes)
  )
    throw new Error('Signed replay or download did not preserve the private PDF bytes.')

  return { objectKey, coldMs: cold.ms, replayMs: replay.ms, pdfBytes: bytes.length }
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await runStagingRendererSmoke(Bun.env)))
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Staging renderer smoke failed.')
    process.exitCode = 1
  }
}

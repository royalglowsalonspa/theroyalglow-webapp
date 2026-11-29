import { expect, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import { invoicePdfObjectKey } from '@rgss/business'
import { runStagingRendererSmoke } from './renderer-smoke.mjs'

const origin = 'https://invoice-staging.theroyalglow.in'
const render = '/v1/invoices'
const download = `${render}/download`
const pdf = '%PDF-1.7\nstartxref\n0\n%%EOF\n'
const env = {
  INVOICE_STAGING_PDF_HMAC_SECRET: 's'.repeat(32),
  INVOICE_STAGING_PDF_ACCESS_CLIENT_ID: 'fixture-client',
  INVOICE_STAGING_PDF_ACCESS_CLIENT_SECRET: 'fixture-access-secret',
  INVOICE_STAGING_PDF_RENDER_FROM: '2025-01-01T00:00:00.000Z',
}

function staging({ exposeChild = false, changeDownload = false, rejectHmacAtEdge = false } = {}) {
  const requests = []
  const savedKeys = new Set()
  return {
    requests,
    savedKeys,
    fetcher: async (input, init) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      expect(url.origin).toBe(origin)
      expect(request.redirect).toBe('manual')
      const access = request.headers.get('cf-access-client-id')
      const clientSecret = request.headers.get('cf-access-client-secret')
      const body = await request.text()
      requests.push({ path: url.pathname, access, clientSecret })
      if (url.pathname !== render && url.pathname !== download) {
        return new Response(null, {
          status: exposeChild && url.pathname === `${download}/unlisted` ? 404 : 403,
        })
      }
      if (
        access !== env.INVOICE_STAGING_PDF_ACCESS_CLIENT_ID ||
        clientSecret !== env.INVOICE_STAGING_PDF_ACCESS_CLIENT_SECRET
      )
        return access
          ? new Response('Access denied', { status: 401, headers: { 'content-type': 'text/html' } })
          : new Response(null, { status: 403 })

      const timestamp = request.headers.get('x-rgss-timestamp')
      expect(timestamp).toMatch(/^\d{13}$/)
      const expected = createHmac('sha256', env.INVOICE_STAGING_PDF_HMAC_SECRET)
        .update(`${timestamp}.${body}`)
        .digest('hex')
      if (request.headers.get('x-rgss-signature') !== expected) {
        return new Response(null, {
          status: 401,
          headers: rejectHmacAtEdge
            ? { 'content-type': 'text/html' }
            : { 'cache-control': 'private, no-store' },
        })
      }
      const value = JSON.parse(body)
      const key = invoicePdfObjectKey(value.invoiceNumber, value.issuedAt)
      expect(value.invoiceNumber).toMatch(/^STAGE-RENDER\//)
      if (url.pathname === download) {
        if (!savedKeys.has(key)) return new Response(null, { status: 404 })
        return new Response(changeDownload ? `${pdf}different bytes` : pdf, {
          headers: { 'content-type': 'application/pdf', 'cache-control': 'private, no-store' },
        })
      }
      if (Date.parse(value.issuedAt) < Date.parse(env.INVOICE_STAGING_PDF_RENDER_FROM)) {
        return new Response(null, { status: 409 })
      }
      expect(value.items).toHaveLength(60)
      expect(value.paymentTenders).toEqual([
        { method: 'cash', amountPaise: 20000 },
        { method: 'upi', amountPaise: 40000 },
      ])
      expect(value.customer.email ?? null).toBeNull()
      const reused = savedKeys.has(key)
      savedKeys.add(key)
      return Response.json({
        invoiceNumber: value.invoiceNumber,
        pdfObjectKey: key,
        pdfBase64: Buffer.from(pdf).toString('base64'),
        reused,
      })
    },
  }
}

test('creates one synthetic PDF and checks renderer identity and replay before cutover', async () => {
  const { fetcher, requests, savedKeys } = staging()
  const result = await runStagingRendererSmoke(env, fetcher)
  expect(savedKeys).toEqual(new Set([result.objectKey]))
  expect(result.pdfBytes).toBe(Buffer.byteLength(pdf))
  for (const path of [render, download]) {
    const route = requests.filter((request) => request.path === path)
    expect(route.some(({ access, clientSecret }) => !access && !clientSecret)).toBe(true)
    expect(
      route.some(
        ({ access, clientSecret }) =>
          access && clientSecret !== env.INVOICE_STAGING_PDF_ACCESS_CLIENT_SECRET,
      ),
    ).toBe(true)
  }
  expect(requests.map(({ path }) => path)).toContain(`${download}/unlisted`)
})

test('stops before rendering if a child route reaches the Worker', async () => {
  const { fetcher, savedKeys } = staging({ exposeChild: true })
  await expect(runStagingRendererSmoke(env, fetcher)).rejects.toThrow(
    /download\/unlisted.*HTTP 404/,
  )
  expect(savedKeys.size).toBe(0)
})

test('rejects different downloaded bytes', async () => {
  const { fetcher } = staging({ changeDownload: true })
  await expect(runStagingRendererSmoke(env, fetcher)).rejects.toThrow(/private PDF bytes/)
})

test('requires the Worker to reject an invalid HMAC', async () => {
  const { fetcher, savedKeys } = staging({ rejectHmacAtEdge: true })
  await expect(runStagingRendererSmoke(env, fetcher)).rejects.toThrow(/Invalid HMAC.*Worker/)
  expect(savedKeys.size).toBe(0)
})

test('requires the staging credentials and past cutoff before any request', async () => {
  const { fetcher, requests } = staging()
  await expect(
    runStagingRendererSmoke({ ...env, INVOICE_STAGING_PDF_ACCESS_CLIENT_SECRET: '' }, fetcher),
  ).rejects.toThrow(/credentials/)
  await expect(
    runStagingRendererSmoke(
      { ...env, INVOICE_STAGING_PDF_RENDER_FROM: '2999-01-01T00:00:00Z' },
      fetcher,
    ),
  ).rejects.toThrow(/cutoff/)
  expect(requests).toEqual([])
})

// @vitest-environment node
import { signRequest } from '@rgss/business'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const { issuePortalCreditNote } = vi.hoisted(() => ({ issuePortalCreditNote: vi.fn() }))
vi.mock('@/lib/invoices/credit-notes', () => ({ issuePortalCreditNote }))

import { POST } from './route'

const secret = 'fixture-commands-secret-32-characters'
const command = {
  version: 1,
  type: 'credit_note.request',
  source: 'staging',
  requestId: '6f1d7c3e-8a5b-4c2d-9e1f-0a2b3c4d5e6f',
  invoiceId: 'inv_1',
  branchId: 'br_1',
  invoiceNumber: 'RS/2627/000123',
  amountPaise: 52_500,
  lineNumbers: [1],
  reason: 'deficient_service',
  note: 'Colour did not take; refunded half.',
  requestedBy: 'manager@example.com',
  approvedBy: 'owner@example.com',
  approvedAt: '2026-12-01T05:00:00.000Z',
}

async function signed(body: unknown, key = secret, timestamp = Date.now()) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  const signature = await signRequest({ secret: key, body: text, timestamp })
  return new Request('https://admin.example.test/api/invoice-portal/credit-notes', {
    method: 'POST',
    body: text,
    headers: {
      'content-type': 'application/json',
      'x-rgss-signature': signature,
      'x-rgss-timestamp': String(timestamp),
    },
  })
}

beforeEach(() => {
  vi.stubEnv('INVOICE_COMMANDS_SOURCE', 'staging')
  vi.stubEnv('INVOICE_COMMANDS_SECRET', secret)
  issuePortalCreditNote.mockReset()
})

afterEach(() => {
  vi.unstubAllEnvs()
})

it('is unavailable until the shared secret is configured', async () => {
  vi.stubEnv('INVOICE_COMMANDS_SECRET', undefined)
  expect((await POST(await signed(command))).status).toBe(503)
  expect(issuePortalCreditNote).not.toHaveBeenCalled()
})

it('refuses unsigned, wrongly signed and stale requests before reading them', async () => {
  const unsigned = new Request('https://admin.example.test/api/invoice-portal/credit-notes', {
    method: 'POST',
    body: JSON.stringify(command),
  })
  expect((await POST(unsigned)).status).toBe(401)
  expect((await POST(await signed(command, `${secret}-other`))).status).toBe(401)
  expect((await POST(await signed(command, secret, Date.now() - 60 * 60 * 1000))).status).toBe(401)
  expect(issuePortalCreditNote).not.toHaveBeenCalled()
})

it('validates the request and its portal source', async () => {
  expect((await POST(await signed('not json'))).status).toBe(400)
  expect((await POST(await signed({ ...command, lineNumbers: [1, 1] }))).status).toBe(400)
  expect((await POST(await signed({ ...command, source: 'production' }))).status).toBe(403)
  expect(issuePortalCreditNote).not.toHaveBeenCalled()
})

it('answers 201 with the issued credit note and 409 with a refusal', async () => {
  issuePortalCreditNote.mockResolvedValueOnce({
    version: 1,
    type: 'credit_note.issued',
    creditNote: { id: 'cn_1', number: 'RS/CN2627/0001' },
  })
  const issued = await POST(await signed(command))
  expect(issued.status).toBe(201)
  expect(await issued.json()).toMatchObject({ creditNote: { number: 'RS/CN2627/0001' } })
  expect(issuePortalCreditNote).toHaveBeenCalledWith(command)

  issuePortalCreditNote.mockResolvedValueOnce({
    version: 1,
    type: 'credit_note.refused',
    requestId: command.requestId,
    code: 'exceeds_remaining',
    message: 'That is more than the chosen lines have left to credit.',
  })
  const refused = await POST(await signed(command))
  expect(refused.status).toBe(409)
  expect(await refused.json()).toMatchObject({ code: 'exceeds_remaining' })
})

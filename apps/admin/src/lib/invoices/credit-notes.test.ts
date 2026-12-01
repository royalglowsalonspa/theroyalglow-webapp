// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest'

const queries = vi.hoisted(() => ({
  findCreditNoteForRequest: vi.fn(),
  readCreditableInvoice: vi.fn(),
  insertCreditNote: vi.fn(),
  readCreditNoteDocument: vi.fn(),
  creditNoteWriteConflict: vi.fn(),
}))
vi.mock('@rgss/db/queries', () => queries)

import type { CreditNoteCommand } from '@rgss/types'
import { issuePortalCreditNote } from './credit-notes'

const command: CreditNoteCommand = {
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

const none = { amountPaise: 0, taxableValuePaise: 0, cgstPaise: 0, sgstPaise: 0 }
const invoice = {
  id: 'inv_1',
  branchId: 'br_1',
  invoiceNumber: 'RS/2627/000123',
  invoiceType: 'service',
  paymentStatus: 'paid',
  taxPointAt: new Date('2026-11-30T10:00:00.000Z'),
  customerId: 'user_1',
  customerName: 'Asha',
  customerEmail: 'asha@example.com',
  taxReviewStatus: 'reviewed',
  issuer: {
    name: 'Royal Glow Rayasandra',
    legalName: null,
    gstin: null,
    address: 'A',
    state: 'KA',
  },
  lines: [
    {
      lineNumber: 1,
      invoiceItemId: 'item_1',
      name: 'Global colour',
      sacCode: '999721',
      taxVersionId: 'tax_1',
      rateBps: 500,
      taxableValuePaise: 100_000,
      taxPaise: 5_000,
      cgstPaise: 2_500,
      sgstPaise: 2_500,
      credited: none,
    },
    {
      lineNumber: 2,
      invoiceItemId: 'item_2',
      name: 'Hair spa',
      sacCode: '999721',
      taxVersionId: 'tax_1',
      rateBps: 500,
      taxableValuePaise: 20_000,
      taxPaise: 1_000,
      cgstPaise: 500,
      sgstPaise: 500,
      credited: none,
    },
  ],
}
const document = { id: 'cn_1', number: 'RS/CN2627/0001' }

beforeEach(() => {
  for (const fn of Object.values(queries)) fn.mockReset()
  queries.findCreditNoteForRequest.mockResolvedValue(null)
  queries.readCreditableInvoice.mockResolvedValue(invoice)
  queries.insertCreditNote.mockResolvedValue(undefined)
  queries.readCreditNoteDocument.mockResolvedValue(document)
  queries.creditNoteWriteConflict.mockReturnValue(null)
})

it('issues the credit note in the year of its tax point, taxed per line', async () => {
  const now = new Date('2026-12-01T06:00:00.000Z')
  const result = await issuePortalCreditNote(command, now)
  expect(result).toEqual({ version: 1, type: 'credit_note.issued', creditNote: document })
  const written = queries.insertCreditNote.mock.calls[0]?.[0]
  expect(written).toMatchObject({
    source: 'staging',
    refundRequestId: command.requestId,
    financialYear: '2627',
    taxPointAt: now,
    reason: 'deficient_service',
    totals: {
      amountPaise: 52_500,
      taxableValuePaise: 50_000,
      cgstPaise: 1_250,
      sgstPaise: 1_250,
      gstPaise: 2_500,
    },
    lines: [
      {
        lineNumber: 1,
        amountPaise: 52_500,
        taxableValuePaise: 50_000,
        cgstPaise: 1_250,
        sgstPaise: 1_250,
      },
    ],
  })
  expect(queries.readCreditNoteDocument).toHaveBeenCalledWith(written.id)
})

it('returns the same credit note for a retried request, and refuses a different one', async () => {
  queries.findCreditNoteForRequest.mockResolvedValue({
    id: 'cn_1',
    invoiceId: 'inv_1',
    amountPaise: 52_500,
  })
  expect(await issuePortalCreditNote(command)).toMatchObject({ creditNote: document })
  expect(await issuePortalCreditNote({ ...command, amountPaise: 100 })).toMatchObject({
    type: 'credit_note.refused',
    code: 'request_conflict',
  })
  expect(queries.insertCreditNote).not.toHaveBeenCalled()
})

it('refuses what it cannot credit', async () => {
  queries.readCreditableInvoice.mockResolvedValueOnce(null)
  expect(await issuePortalCreditNote(command)).toMatchObject({ code: 'invoice_not_found' })
  queries.readCreditableInvoice.mockResolvedValueOnce({ ...invoice, paymentStatus: 'pending' })
  expect(await issuePortalCreditNote(command)).toMatchObject({ code: 'invoice_not_creditable' })
  queries.readCreditableInvoice.mockResolvedValueOnce({
    ...invoice,
    lines: [{ ...invoice.lines[0], rateBps: null }],
  })
  expect(await issuePortalCreditNote(command)).toMatchObject({ code: 'invoice_not_itemised' })
  expect(await issuePortalCreditNote({ ...command, lineNumbers: [3] })).toMatchObject({
    code: 'line_not_found',
  })
  expect(await issuePortalCreditNote({ ...command, amountPaise: 105_001 })).toMatchObject({
    code: 'exceeds_remaining',
  })
  expect(queries.insertCreditNote).not.toHaveBeenCalled()
})

it('turns a lost race into a replay or a refusal', async () => {
  queries.insertCreditNote.mockRejectedValueOnce(new Error('unique'))
  queries.creditNoteWriteConflict.mockReturnValueOnce('replay')
  queries.findCreditNoteForRequest
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ id: 'cn_1', invoiceId: 'inv_1', amountPaise: 52_500 })
  expect(await issuePortalCreditNote(command)).toMatchObject({ creditNote: document })

  queries.insertCreditNote.mockRejectedValueOnce(new Error('check'))
  queries.creditNoteWriteConflict.mockReturnValueOnce('line_taken')
  expect(await issuePortalCreditNote(command)).toMatchObject({ code: 'exceeds_remaining' })

  queries.insertCreditNote.mockRejectedValueOnce(new Error('database down'))
  await expect(issuePortalCreditNote(command)).rejects.toThrow('database down')
})

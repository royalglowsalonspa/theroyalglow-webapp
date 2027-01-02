/************************************************************
 * Module Name  : InvoiceDetail (component test)
 * Scope        : Admin Portal — Billing, invoice page
 *
 * Description  : An invoice never changes once issued; a refund is a credit
 *                note against it (finance-platform design SM-3). The page
 *                lists the invoice's credit notes and the amount left after
 *                them, and shows nothing extra when there are none.
 ************************************************************/

import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}))

import { InvoiceDetail } from './invoice-detail'

const INVOICE = {
  id: 'inv1',
  invoiceNumber: 'RS/2627/000123',
  customerId: 'u1',
  customerName: 'Asha',
  customerEmail: 'asha@example.com',
  bookingId: 'bk1',
  subtotalPaise: 105_000,
  discountAmountPaise: 0,
  taxableValuePaise: 100_000,
  gstAmountPaise: 5_000,
  cgstPaise: 2_500,
  sgstPaise: 2_500,
  totalAmountPaise: 105_000,
  invoiceType: 'service',
  paymentMethod: 'upi',
  paymentTenders: null,
  paymentStatus: 'paid',
  paymentReference: null,
  gemsEarned: 10,
  gemsRedeemed: 0,
  pdfUrl: null,
  notes: null,
  paidAt: '2026-11-30T10:00:00.000Z',
  createdAt: '2026-11-30T10:00:00.000Z',
  taxPointAt: '2026-11-30T10:00:00.000Z',
  taxReviewStatus: 'reviewed',
  issuerName: 'Royal Glow Rayasandra',
  issuerLegalName: null,
  issuerGstin: null,
  items: [
    {
      id: 'it1',
      serviceNameSnapshot: 'Global colour',
      staffNameSnapshot: 'Lata',
      quantity: 1,
      unitPricePaise: 105_000,
      totalPricePaise: 105_000,
      sacCode: '999721',
      rateBps: 500,
      discountPaise: 0,
      taxPaise: 5_000,
    },
  ],
}

const CREDIT_NOTE = {
  id: 'cn1',
  creditNoteNumber: 'RS/CN2627/0001',
  taxPointAt: '2026-12-01T06:00:00.000Z',
  reason: 'deficient_service',
  note: 'Colour faded within a week',
  amountPaise: 52_500,
  taxableValuePaise: 50_000,
  gstPaise: 2_500,
  approvedBy: 'owner@example.com',
  gemsReversed: 5,
}

function stubInvoice(data: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true, data }) })),
  )
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('InvoiceDetail credit notes', () => {
  it('lists the credit notes and what is left of the invoice after them', async () => {
    stubInvoice({ invoice: INVOICE, creditNotes: [CREDIT_NOTE] })
    render(<InvoiceDetail invoiceId="inv1" />)
    const section = await screen.findByRole('region', { name: 'Credit notes' })
    expect(within(section).getByText('RS/CN2627/0001')).toBeTruthy()
    expect(within(section).getByText(/Service found deficient/)).toBeTruthy()
    expect(within(section).getByText('Colour faded within a week')).toBeTruthy()
    expect(within(section).getByText(/approved by owner@example\.com/)).toBeTruthy()
    // Half the invoice credited: 5 of its 10 gems were taken back.
    expect(within(section).getByText(/5 gems taken back/)).toBeTruthy()
    // ₹1,050.00 less ₹525.00.
    expect(within(section).getByText('₹525.00')).toBeTruthy()
    expect(within(section).getByText('− ₹525.00')).toBeTruthy()
  })

  it('shows no credit-note section for an invoice without any', async () => {
    stubInvoice({ invoice: INVOICE, creditNotes: [] })
    render(<InvoiceDetail invoiceId="inv1" />)
    expect(await screen.findByText('RS/2627/000123')).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'Credit notes' })).toBeNull()
  })
})

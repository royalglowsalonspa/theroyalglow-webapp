import { z } from 'zod'
import { INVOICE_ISSUE_EVENT_PATH, invoiceEventIdSchema } from './invoice-issue-event'
import { invoiceReconciliationMonthSchema } from './invoice-reconciliation'

export const INVOICE_CHECKOUT_COLLECTIONS_PATH = `${INVOICE_ISSUE_EVENT_PATH}/checkout-collections`
export const MAX_INVOICE_SETTLEMENT_RECEIPTS = 4000
export const INVOICE_CHECKOUT_COLLECTIONS_MAX_BYTES = 1024 * 1024
export const invoiceCheckoutCollectionMethodSchema = z.enum(['cash', 'upi', 'card', 'online'])

const settlementReceiptSchema = z.strictObject({
  id: invoiceEventIdSchema.max(64),
  receivedOn: z.iso.date(),
  method: z.enum(['upi', 'card']),
  amountPaise: z.int().positive(),
  reference: invoiceEventIdSchema.optional(),
})

export type CheckoutSettlementReceipt = z.infer<typeof settlementReceiptSchema>

export const checkoutCollectionsSnapshotSchema = z
  .strictObject({
    version: z.literal(1),
    type: z.literal('invoice.checkout-collections'),
    source: z.string().min(1).max(32),
    branchId: invoiceEventIdSchema,
    month: invoiceReconciliationMonthSchema,
    observedAt: z.iso.datetime(),
    rows: z
      .array(
        z.strictObject({
          day: z.iso.date(),
          method: invoiceCheckoutCollectionMethodSchema,
          receiptCount: z.int().positive(),
          totalPaise: z.int().positive(),
        }),
      )
      .max(31 * 4),
    settlementReceipts: z
      .array(settlementReceiptSchema)
      .max(MAX_INVOICE_SETTLEMENT_RECEIPTS)
      .optional(),
  })
  .refine(({ month, rows }) => {
    const days = new Set<string>()
    let totalPaise = 0
    let receiptCount = 0
    for (const row of rows) {
      const key = `${row.day}/${row.method}`
      if (!row.day.startsWith(`${month}-`) || days.has(key) || row.totalPaise < row.receiptCount)
        return false
      days.add(key)
      totalPaise += row.totalPaise
      receiptCount += row.receiptCount
    }
    return Number.isSafeInteger(totalPaise) && Number.isSafeInteger(receiptCount)
  })
  .refine(({ rows, settlementReceipts }) => {
    if (!settlementReceipts) return true
    const electronic = new Map(
      rows
        .filter((row) => row.method === 'upi' || row.method === 'card')
        .map((row) => [
          `${row.day}/${row.method}`,
          { count: row.receiptCount, paise: row.totalPaise },
        ]),
    )
    const ids = new Set<string>()
    for (const receipt of settlementReceipts) {
      const total = electronic.get(`${receipt.receivedOn}/${receipt.method}`)
      if (!total || ids.has(receipt.id) || total.count < 1 || total.paise < receipt.amountPaise)
        return false
      ids.add(receipt.id)
      total.count--
      total.paise -= receipt.amountPaise
    }
    return [...electronic.values()].every(({ count, paise }) => count === 0 && paise === 0)
  })

export type CheckoutCollectionsSnapshot = z.infer<typeof checkoutCollectionsSnapshotSchema>

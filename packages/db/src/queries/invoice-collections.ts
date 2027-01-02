import { type CheckoutSettlementReceipt, MAX_INVOICE_SETTLEMENT_RECEIPTS } from '@rgss/types'
import { sql } from 'drizzle-orm'
import { db } from '../index'
import type { paymentMethodEnum } from '../schema/enums'

type CheckoutCollection = {
  day: string
  method: (typeof paymentMethodEnum.enumValues)[number]
  receiptCount: number
  totalPaise: number
}

type CheckoutCollectionResult = Omit<CheckoutCollection, 'receiptCount' | 'totalPaise'> & {
  receiptCount: string
  totalPaise: string
  receipts: CheckoutSettlementReceipt[] | null
}

function parseAggregate(value: string): number {
  const parsed = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed)) {
    throw new RangeError('Checkout collections aggregate is outside the safe integer range')
  }
  return parsed
}

/** Checkout totals and electronic receipts from one read of the branch payment ledger. */
export async function readCheckoutCollections(
  startAt: Date,
  endAt: Date,
  branchId: string,
): Promise<{ rows: CheckoutCollection[]; settlementReceipts?: CheckoutSettlementReceipt[] }> {
  if (!(startAt < endAt)) throw new RangeError('Invalid checkout collections period')
  const { rows } = await db.execute<CheckoutCollectionResult>(sql`
    WITH payments AS (
      SELECT p.id, p.received_at, p.payment_method, p.amount_paise,
             count(*) FILTER (WHERE p.payment_method IN ('upi', 'card')) OVER () AS electronic_count
      FROM customer_payment p
      WHERE p.branch_id = ${branchId} AND p.source = 'service_checkout'
        AND p.received_at >= ${startAt.toISOString()}::timestamptz
        AND p.received_at < ${endAt.toISOString()}::timestamptz
    )
    SELECT to_char(p.received_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS day,
           p.payment_method::text AS method,
           count(*)::text AS "receiptCount",
           sum(p.amount_paise)::text AS "totalPaise",
           jsonb_agg(jsonb_build_object(
             'id', p.id,
             'receivedOn', to_char(p.received_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD'),
             'method', p.payment_method::text,
             'amountPaise', p.amount_paise
           ) ORDER BY p.id) FILTER (
             WHERE p.payment_method IN ('upi', 'card')
               AND p.electronic_count <= ${MAX_INVOICE_SETTLEMENT_RECEIPTS}
           ) AS receipts
    FROM payments p
    GROUP BY day, method
    ORDER BY day, method
  `)
  const totals = rows.map(({ day, method, receiptCount, totalPaise }) => ({
    day,
    method,
    receiptCount: parseAggregate(receiptCount),
    totalPaise: parseAggregate(totalPaise),
  }))
  const complete = rows.every(
    ({ method, receipts }) => (method !== 'upi' && method !== 'card') || receipts !== null,
  )
  return {
    rows: totals,
    ...(complete ? { settlementReceipts: rows.flatMap(({ receipts }) => receipts ?? []) } : {}),
  }
}

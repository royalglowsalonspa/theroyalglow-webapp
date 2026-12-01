// The derived journal (src/books-ledger.ts): every entry balances, each
// document posts to the accounts its kind names, and the trial balance and
// profit and loss add up.
import assert from 'node:assert/strict'
import test from 'node:test'
import { deriveJournal, profitAndLoss, trialBalance } from '../src/books-ledger.ts'

const documents = {
  invoices: [
    {
      number: 'RS/2627/000001',
      issuedOn: '2026-11-03',
      type: 'service',
      taxablePaise: 100_000,
      cgstPaise: 2_500,
      sgstPaise: 2_500,
      tenders: [{ method: 'cash', amountPaise: 105_000 }],
    },
    {
      number: 'RS/2627/000002',
      issuedOn: '2026-11-04',
      type: 'service',
      taxablePaise: 50_000,
      cgstPaise: 1_250,
      sgstPaise: 1_251,
      // A split payment, a paisa off the tax facts: the paisa goes to rounding.
      tenders: [
        { method: 'cash', amountPaise: 20_000 },
        { method: 'upi', amountPaise: 32_500 },
      ],
    },
    {
      number: 'RS/2627/000003',
      issuedOn: '2026-11-05',
      type: 'membership_purchase',
      taxablePaise: 952_381,
      cgstPaise: 23_809,
      sgstPaise: 23_810,
      tenders: [{ method: 'card', amountPaise: 1_000_000 }],
    },
    {
      number: 'RS/2627/000004',
      issuedOn: '2026-11-06',
      type: 'membership_session',
      taxablePaise: 0,
      cgstPaise: 0,
      sgstPaise: 0,
      tenders: [{ method: 'cash', amountPaise: 0 }],
    },
  ],
  creditNotes: [
    {
      number: 'RS/CN2627/0001',
      issuedOn: '2026-11-10',
      invoiceNumber: 'RS/2627/000001',
      amountPaise: 10_500,
      taxablePaise: 10_000,
      cgstPaise: 250,
      sgstPaise: 250,
    },
  ],
  refundPayouts: [
    { invoiceNumber: 'RS/2627/000001', paidOn: '2026-11-11', method: 'cash', amountPaise: 10_500 },
  ],
  supplierBills: [
    {
      supplier: 'Linen supplier',
      billNumber: 'L-1',
      billedOn: '2026-11-02',
      category: 'consumables',
      totalPaise: 11_800,
      gstPaise: 1_800,
    },
    {
      supplier: 'Landlord',
      billNumber: 'R-11',
      billedOn: '2026-11-01',
      category: 'rent',
      totalPaise: 500_000,
      gstPaise: null,
    },
  ],
  supplierPayments: [
    {
      supplier: 'Linen supplier',
      billNumber: 'L-1',
      paidOn: '2026-11-12',
      method: 'upi',
      amountPaise: 11_800,
    },
    {
      supplier: 'Landlord',
      billNumber: 'R-11',
      paidOn: '2026-11-12',
      method: 'cash',
      amountPaise: 100_000,
    },
  ],
  deposits: [{ reference: 'UTR000001', creditedOn: '2026-11-13', amountPaise: 50_000 }],
  cashCounts: [
    { day: '2026-11-03', revision: 1, variancePaise: -500 },
    { day: '2026-11-04', revision: 2, variancePaise: 200 },
    { day: '2026-11-05', revision: 1, variancePaise: 0 },
  ],
  manual: [
    {
      id: '00000000-0000-4000-8000-000000000001',
      date: '2026-11-30',
      memo: 'Salaries for November',
      lines: [
        { account: '5300', debit: 300_000, credit: 0 },
        { account: '1010', debit: 0, credit: 300_000 },
      ],
      reversesId: null,
      reversedBy: null,
      createdBy: 'owner@example.com',
      createdAt: 1,
    },
  ],
}

const sum = (lines, side) => lines.reduce((total, line) => total + line[side], 0)

test('every derived entry balances, and a zero-value invoice posts nothing', () => {
  const journal = deriveJournal(documents)
  for (const entry of journal) {
    assert.equal(sum(entry.lines, 'debit'), sum(entry.lines, 'credit'), entry.reference)
    assert.ok(
      entry.lines.every((line) => line.debit > 0 !== line.credit > 0),
      entry.reference,
    )
  }
  assert.ok(!journal.some((entry) => entry.reference === 'RS/2627/000004'))
  // Sorted by date, then document kind.
  assert.deepEqual(
    journal.map((entry) => entry.date),
    journal.map((entry) => entry.date).toSorted(),
  )
  // A zero variance posts nothing; the two others post to cash over and short.
  assert.equal(journal.filter((entry) => entry.kind === 'cash_count').length, 2)
})

test('each document posts to the accounts of its kind', () => {
  const journal = deriveJournal(documents)
  const linesOf = (reference) => journal.find((entry) => entry.reference === reference)?.lines
  assert.deepEqual(linesOf('RS/2627/000001'), [
    { account: '1000', debit: 105_000, credit: 0 },
    { account: '4000', debit: 0, credit: 100_000 },
    { account: '2100', debit: 0, credit: 2_500 },
    { account: '2110', debit: 0, credit: 2_500 },
  ])
  assert.deepEqual(linesOf('RS/2627/000002'), [
    { account: '1000', debit: 20_000, credit: 0 },
    { account: '1010', debit: 32_500, credit: 0 },
    { account: '4000', debit: 0, credit: 50_000 },
    { account: '2100', debit: 0, credit: 1_250 },
    { account: '2110', debit: 0, credit: 1_251 },
    { account: '5990', debit: 1, credit: 0 },
  ])
  assert.equal(linesOf('RS/2627/000003')?.[1]?.account, '4100')
  assert.deepEqual(linesOf('RS/CN2627/0001'), [
    { account: '4900', debit: 10_000, credit: 0 },
    { account: '2100', debit: 250, credit: 0 },
    { account: '2110', debit: 250, credit: 0 },
    { account: '2300', debit: 0, credit: 10_500 },
  ])
  assert.deepEqual(linesOf('Linen supplier · L-1')?.slice(0, 3), [
    { account: '5000', debit: 10_000, credit: 0 },
    { account: '1200', debit: 1_800, credit: 0 },
    { account: '2200', debit: 0, credit: 11_800 },
  ])
  // A bill without recorded GST is all expense.
  assert.deepEqual(
    journal.find(
      (entry) => entry.kind === 'supplier_bill' && entry.reference.startsWith('Landlord'),
    )?.lines,
    [
      { account: '5100', debit: 500_000, credit: 0 },
      { account: '2200', debit: 0, credit: 500_000 },
    ],
  )
  assert.deepEqual(journal.find((entry) => entry.kind === 'deposit')?.lines, [
    { account: '1010', debit: 50_000, credit: 0 },
    { account: '1000', debit: 0, credit: 50_000 },
  ])
  assert.deepEqual(journal.find((entry) => entry.kind === 'refund_payout')?.lines, [
    { account: '2300', debit: 10_500, credit: 0 },
    { account: '1000', debit: 0, credit: 10_500 },
  ])
})

test('the trial balance balances and the profit and loss adds up', () => {
  const journal = deriveJournal(documents)
  const balance = trialBalance(journal)
  assert.equal(balance.debitPaise, balance.creditPaise)
  const cash = balance.rows.find((row) => row.code === '1000')
  // In: 105,000 + 20,000 + 200 over. Out: 500 short, 10,500 refund, 100,000 rent, 50,000 deposit.
  assert.equal(cash.debitPaise - cash.creditPaise, 125_200 - 161_000)
  const pnl = profitAndLoss(journal)
  assert.equal(pnl.incomePaise, 100_000 + 50_000 + 952_381 - 10_000 - 300)
  assert.equal(pnl.expensesPaise, 10_000 + 500_000 + 300_000 + 1)
  assert.equal(pnl.profitPaise, pnl.incomePaise - pnl.expensesPaise)
  assert.ok(pnl.income.some((row) => row.code === '4900' && row.amountPaise === -10_000))
})

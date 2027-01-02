// The derived journal (src/books-ledger.ts): every entry balances, each
// document posts to the accounts its kind names, and the trial balance and
// profit and loss add up.
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  aggregateDocuments,
  aggregateTotals,
  balanceSheet,
  debitOnly,
  deriveJournal,
  emptyAggregates,
  financialYearStart,
  JOURNAL_CSV_HEADER,
  journalRows,
  MANUAL_ACCOUNTS,
  mergeTotals,
  profitAndLoss,
  profitOf,
  totalsOf,
  trialBalance,
  trialBalanceWithOpening,
} from '../src/books-ledger.ts'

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

const totalsArray = (totals) =>
  [...totals]
    .filter(([, total]) => total.debit || total.credit)
    .map(([account, total]) => [account, total.debit, total.credit])
    .sort(([a], [b]) => a.localeCompare(b))

/** A deterministic pseudo-random month of documents (a linear congruential generator). */
function randomDocuments(seed) {
  let state = seed
  const next = (max) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return state % max
  }
  const methods = ['cash', 'upi', 'card']
  const day = () => `2026-11-${String(next(28) + 1).padStart(2, '0')}`
  const invoices = Array.from({ length: 40 }, (_, i) => {
    const taxable = next(200_000)
    const cgst = Math.round(taxable * 0.025) + next(3) - 1
    const sgst = Math.round(taxable * 0.025) + next(3) - 1
    const total = Math.max(0, taxable + cgst + sgst + next(5) - 2)
    const first = methods[next(3)]
    const second = methods.filter((m) => m !== first)[next(2)]
    const cash = next(total + 1)
    return {
      number: `RS/2627/${String(i + 1).padStart(6, '0')}`,
      issuedOn: day(),
      type: ['service', 'membership_purchase', 'membership_session', null][next(4)],
      taxablePaise: taxable,
      cgstPaise: Math.max(cgst, 0),
      sgstPaise: Math.max(sgst, 0),
      tenders:
        next(4) === 0 && total > 1
          ? [
              { method: first, amountPaise: Math.max(1, cash) },
              { method: second, amountPaise: total - Math.max(1, cash) },
            ]
          : [{ method: methods[next(3)], amountPaise: total }],
    }
  })
  const creditNotes = Array.from({ length: 8 }, (_, i) => {
    const taxable = next(20_000)
    const cgst = Math.round(taxable * 0.025)
    const sgst = Math.round(taxable * 0.025) + next(2)
    return {
      number: `RS/CN2627/${String(i + 1).padStart(4, '0')}`,
      issuedOn: day(),
      invoiceNumber: 'RS/2627/000001',
      amountPaise: taxable + cgst + sgst + next(3) - 1,
      taxablePaise: taxable,
      cgstPaise: cgst,
      sgstPaise: sgst,
    }
  })
  const categories = ['consumables', 'rent', 'utilities', 'other']
  return {
    invoices,
    creditNotes,
    refundPayouts: Array.from({ length: 6 }, () => ({
      invoiceNumber: 'RS/2627/000001',
      paidOn: day(),
      method: ['cash', 'upi', 'card', 'bank_transfer'][next(4)],
      amountPaise: next(9_000) + 1,
    })),
    supplierBills: Array.from({ length: 6 }, (_, i) => {
      const total = next(50_000) + 1
      return {
        supplier: `Supplier ${i}`,
        billNumber: `B-${i}`,
        billedOn: day(),
        category: categories[next(4)],
        totalPaise: total,
        gstPaise: next(3) === 0 ? null : next(total + 1),
      }
    }),
    supplierPayments: Array.from({ length: 5 }, (_, i) => ({
      supplier: `Supplier ${i}`,
      billNumber: `B-${i}`,
      paidOn: day(),
      method: ['cash', 'upi', 'bank_transfer'][next(3)],
      amountPaise: next(20_000) + 1,
    })),
    deposits: Array.from({ length: 3 }, (_, i) => ({
      reference: `DEP-${i}`,
      creditedOn: day(),
      amountPaise: next(100_000) + 1,
    })),
    cashCounts: Array.from({ length: 6 }, (_, i) => ({
      day: day(),
      revision: i + 1,
      variancePaise: next(2_001) - 1_000,
    })),
    manual: [
      {
        id: 'm1',
        date: day(),
        memo: 'Salaries',
        lines: [
          { account: '5300', debit: 30_000, credit: 0 },
          { account: '1010', debit: 0, credit: 30_000 },
        ],
        reversesId: null,
        reversedBy: null,
        createdBy: 'owner@example.com',
        createdAt: 1,
      },
      {
        id: 'm2',
        date: day(),
        memo: 'GST paid',
        lines: [
          { account: '2100', debit: 4_000, credit: 0 },
          { account: '2110', debit: 4_000, credit: 0 },
          { account: '1010', debit: 0, credit: 8_000 },
        ],
        reversesId: null,
        reversedBy: null,
        createdBy: 'owner@example.com',
        createdAt: 2,
      },
    ],
  }
}

test('the sums D1 keeps post to the same totals as the journal of the documents behind them', () => {
  for (const seed of [1, 7, 42, 2026, 99_991]) {
    const docs = randomDocuments(seed)
    assert.deepEqual(
      totalsArray(aggregateTotals(aggregateDocuments(docs))),
      totalsArray(totalsOf(deriveJournal(docs))),
      `seed ${seed}`,
    )
  }
  assert.deepEqual(
    totalsArray(aggregateTotals(aggregateDocuments(documents))),
    totalsArray(totalsOf(deriveJournal(documents))),
  )
  assert.deepEqual(totalsArray(aggregateTotals(emptyAggregates())), [])
})

test('balances carry forward: the opening of one month is the closing of the last', () => {
  const october = deriveJournal(randomDocuments(3))
  const november = deriveJournal(documents)
  const opening = totalsOf(october)
  const trial = trialBalanceWithOpening(opening, november)
  const closing = mergeTotals(opening, totalsOf(november))
  for (const row of trial.rows) {
    const total = closing.get(row.code) ?? { debit: 0, credit: 0 }
    assert.equal(row.closingPaise, total.debit - total.credit, row.code)
    assert.equal(row.closingPaise, row.openingPaise + row.debitPaise - row.creditPaise, row.code)
  }
  // Every entry balances, so the balances net to zero before and after.
  assert.equal(trial.openingPaise, 0)
  assert.equal(trial.closingPaise, 0)
  assert.equal(trial.debitPaise, trial.creditPaise)
})

test('the balance sheet balances, with the year’s profit apart from earlier years’', () => {
  const earlier = totalsOf(deriveJournal(randomDocuments(11)))
  const year = mergeTotals(
    totalsOf(deriveJournal(randomDocuments(12))),
    totalsOf(deriveJournal(documents)),
  )
  const sheet = balanceSheet(earlier, year)
  assert.equal(sheet.balanced, true)
  assert.equal(sheet.assetsPaise, sheet.fundsPaise)
  assert.equal(sheet.profitBroughtForwardPaise, profitOf(earlier))
  assert.equal(sheet.profitThisYearPaise, profitOf(year))
  const cash = sheet.assets.find((row) => row.code === '1000')
  const all = mergeTotals(earlier, year).get('1000')
  assert.equal(cash?.amountPaise ?? 0, (all?.debit ?? 0) - (all?.credit ?? 0))
  // GST paid by a manual entry lowers the output GST owed.
  const owed = (sheetOf) => sheetOf.liabilities.find((row) => row.code === '2100')?.amountPaise ?? 0
  const withoutPayment = balanceSheet(
    earlier,
    totalsOf(deriveJournal({ ...documents, manual: [] })),
  )
  const withPayment = balanceSheet(earlier, totalsOf(deriveJournal(documents)))
  assert.ok(owed(withPayment) <= owed(withoutPayment))
})

test('the financial year starts on 1 April and the journal CSV has a row per line', () => {
  assert.equal(financialYearStart('2026-04'), '2026-04-01')
  assert.equal(financialYearStart('2027-03'), '2026-04-01')
  assert.equal(financialYearStart('2026-12'), '2026-04-01')
  const journal = deriveJournal(documents)
  const rows = journalRows(journal)
  assert.equal(
    rows.length,
    journal.reduce((sum, entry) => sum + entry.lines.length, 0),
  )
  assert.equal(JOURNAL_CSV_HEADER.length, rows[0].length)
  const debits = rows.reduce((sum, row) => sum + row[7], 0)
  const credits = rows.reduce((sum, row) => sum + row[8], 0)
  assert.equal(debits, credits)
  assert.ok(debitOnly('2100') && debitOnly('2110') && !debitOnly('1010') && !debitOnly('4000'))
  assert.ok(MANUAL_ACCOUNTS.some((account) => account.code === '2100'))
  assert.ok(!MANUAL_ACCOUNTS.some((account) => account.code === '4000'))
})

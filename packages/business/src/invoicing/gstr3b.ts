/************************************************************
 * Project      : theroyalglow-webapp
 * Module Name  : business/invoicing/gstr3b
 * Scope        : Business Logic (pure)
 *
 * Description  : The GSTR-3B summary of one GSTIN's month (finance-platform
 *                FD-11), from the same figures as its GSTR-1 (./gstr1):
 *                Table 3.1(a), outward taxable supplies net of the credit
 *                notes issued in the month (FD-10), and the output tax those
 *                supplies owe. Every supply is intra-state and to unregistered
 *                customers, so there is no integrated tax, no Table 3.2 row
 *                and no cess. Input tax credit (Table 4) is not computed: the
 *                CA takes it from GSTR-2B.
 *
 * Notes        : A worksheet for the CA, never a filing. GSTR-3B takes no
 *                negative value, so a month whose credit notes exceed its
 *                invoices is flagged for the CA instead of netted below zero.
 ************************************************************/
import type { Gstr1, Gstr1Amounts } from './gstr1'

export type Gstr3bTax = Gstr1Amounts & { igstPaise: 0; cessPaise: 0 }

export type Gstr3b = {
  gstin: string
  month: string
  /** The return period, 'MMYYYY'. */
  fp: string
  /** Invoices issued in the month. */
  invoiced: Gstr1Amounts
  /** Credit notes issued in the month. */
  credited: Gstr1Amounts
  /** Table 3.1(a): invoiced less credited. */
  outward: Gstr3bTax
  /** The output tax of Table 3.1(a), before any input tax credit. */
  payablePaise: number
  /** Credit notes exceed the invoices on some figure: the CA decides how to report it. */
  negative: boolean
}

const zero = (): Gstr1Amounts => ({ taxablePaise: 0, cgstPaise: 0, sgstPaise: 0 })

function add(total: Gstr1Amounts, amounts: Gstr1Amounts) {
  total.taxablePaise += amounts.taxablePaise
  total.cgstPaise += amounts.cgstPaise
  total.sgstPaise += amounts.sgstPaise
}

export function buildGstr3b(gstr1: Gstr1): Gstr3b {
  const invoiced = zero()
  const credited = zero()
  for (const row of gstr1.b2cs) {
    add(invoiced, row.invoiced)
    add(credited, row.credited)
  }
  const outward: Gstr3bTax = {
    taxablePaise: invoiced.taxablePaise - credited.taxablePaise,
    cgstPaise: invoiced.cgstPaise - credited.cgstPaise,
    sgstPaise: invoiced.sgstPaise - credited.sgstPaise,
    igstPaise: 0,
    cessPaise: 0,
  }
  return {
    gstin: gstr1.gstin,
    month: gstr1.month,
    fp: gstr1.fp,
    invoiced,
    credited,
    outward,
    payablePaise: outward.cgstPaise + outward.sgstPaise,
    negative: outward.taxablePaise < 0 || outward.cgstPaise < 0 || outward.sgstPaise < 0,
  }
}

/** The CA's working paper: one row per figure, amounts in paise. */
export const GSTR3B_CSV_HEADER = [
  'table',
  'description',
  'taxable_value_paise',
  'integrated_tax_paise',
  'central_tax_paise',
  'state_tax_paise',
  'cess_paise',
] as const

export function gstr3bRows(summary: Gstr3b): (string | number)[][] {
  const row = (table: string, description: string, amounts: Gstr1Amounts) => [
    table,
    description,
    amounts.taxablePaise,
    0,
    amounts.cgstPaise,
    amounts.sgstPaise,
    0,
  ]
  return [
    row(
      '3.1(a)',
      'Outward taxable supplies (other than zero rated, nil rated and exempted)',
      summary.outward,
    ),
    row('3.1(a) invoiced', 'Invoices issued in the month', summary.invoiced),
    row('3.1(a) credited', 'Credit notes issued in the month', summary.credited),
  ]
}

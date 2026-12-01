import { z } from 'zod'

const amount = z.int().nonnegative()
const totals = z.object({
  lineCount: amount,
  taxablePaise: amount,
  cgstPaise: amount,
  sgstPaise: amount,
  gstPaise: amount,
})
const group = totals.extend({
  gstin: z.string().nullable(),
  reviewStatus: z.enum(['reviewed', 'provisional']),
})
const breakdownSchema = z.object({
  gst: z.object({
    groupCount: amount,
    groups: z.array(group).max(50),
    provisional: z.object({ invoiceCount: amount }),
    exceptionCount: amount,
  }),
  // Close packages from version 2 also hold the month's credit notes (all groups).
  creditNotes: z.object({ groups: z.array(group) }).optional(),
})

type Totals = z.infer<typeof totals>

function selectReviewed(groups: readonly z.infer<typeof group>[], gstin: string): Totals | null {
  const selected = { lineCount: 0, taxablePaise: 0, cgstPaise: 0, sgstPaise: 0, gstPaise: 0 }
  for (const entry of groups) {
    if (entry.reviewStatus !== 'reviewed' || entry.gstin !== gstin) continue
    if (entry.cgstPaise + entry.sgstPaise !== entry.gstPaise) return null
    selected.lineCount += entry.lineCount
    selected.taxablePaise += entry.taxablePaise
    selected.cgstPaise += entry.cgstPaise
    selected.sgstPaise += entry.sgstPaise
    selected.gstPaise += entry.gstPaise
  }
  return Object.values(selected).every(Number.isSafeInteger) ? selected : null
}

/**
 * The reviewed taxes a saved branch draft holds for one GSTIN: its invoices,
 * its credit notes (null on drafts saved before they held credit notes) and
 * the net GST.
 */
export function readGstinDraftTotals(breakdown: unknown, gstin: string) {
  const parsed = breakdownSchema.safeParse(breakdown)
  if (!parsed.success) return null
  const { groups, groupCount, exceptionCount, provisional } = parsed.data.gst
  if (groupCount < groups.length) return null
  const provisionalCount = provisional.invoiceCount
  if (groupCount > groups.length) {
    return { totals: null, credited: null, netGstPaise: null, exceptionCount, provisionalCount }
  }
  const selected = selectReviewed(groups, gstin)
  if (!selected) return null
  const creditGroups = parsed.data.creditNotes?.groups
  const credited = creditGroups ? selectReviewed(creditGroups, gstin) : null
  if (creditGroups && !credited) return null
  return {
    totals: selected,
    credited,
    netGstPaise: credited ? selected.gstPaise - credited.gstPaise : null,
    exceptionCount,
    provisionalCount,
  }
}

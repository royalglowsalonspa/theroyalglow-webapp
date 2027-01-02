import { z } from 'zod'
import { invoicePortalEmail } from './invoice-roster'

/**
 * Admin's invoice portal panel (Users & Roles): a branch's chartered
 * accountants and, for the Developer, who emails its customer invoices.
 * `branchId` is the branch the page was rendered for (409 after a switch).
 */

const renderedBranchId = z.string().min(1).max(80)

/** POST /api/invoice-access: give a chartered accountant read-only access. */
export const invoiceAccountantAddSchema = z.strictObject({
  branchId: renderedBranchId,
  email: invoicePortalEmail,
  name: z
    .string()
    .trim()
    .max(120)
    .nullish()
    .transform((value) => value || null),
})

/** DELETE /api/invoice-access: remove a chartered accountant. */
export const invoiceAccountantRemoveSchema = z.strictObject({
  branchId: renderedBranchId,
  email: invoicePortalEmail,
})

/** PATCH /api/invoice-access: the invoice portal emails new invoices (Developer). */
export const invoiceAutomaticEmailSchema = z.strictObject({
  branchId: renderedBranchId,
  automaticEmail: z.boolean(),
})

export type InvoiceAccountantAddInput = z.infer<typeof invoiceAccountantAddSchema>

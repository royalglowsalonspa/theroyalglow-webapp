import { z } from 'zod'

/**
 * The signed snapshot Admin sends the invoice portal of who may use it at each
 * branch. Admin is the only place this is managed: a branch's Owner and
 * Manager come from its role holders, its chartered accountants (CAs) from
 * Users & Roles, and the Developer gets owner-level access at every branch.
 */

/** Largest signed roster body the invoice portal accepts. */
export const INVOICE_STAFF_ROSTER_MAX_BYTES = 128 * 1024

/** Most chartered accountants one branch can give invoice portal access. */
export const INVOICE_ACCOUNTANTS_PER_BRANCH = 10

/** The roles a person can hold at one branch in the invoice portal. */
export const INVOICE_PORTAL_ROLES = ['owner', 'manager', 'accountant'] as const
export type InvoicePortalRole = (typeof INVOICE_PORTAL_ROLES)[number]

const branchId = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/)

/**
 * A Google sign-in address as the portal compares it: trimmed and lower-case.
 * Any Google account works, including a CA firm's Google Workspace address.
 */
export const invoicePortalEmail = z.string().trim().toLowerCase().max(254).pipe(z.email())

const assignment = z.strictObject({
  branchId,
  email: invoicePortalEmail,
  role: z.enum(INVOICE_PORTAL_ROLES),
})

const branch = z.strictObject({
  id: branchId,
  name: z.string().trim().min(1).max(120),
})

export const invoiceStaffRosterSchema = z
  .strictObject({
    version: z.literal(2),
    type: z.literal('staff.roster'),
    source: z.string().min(1).max(32),
    revision: z.int().positive(),
    /** Owner-level access at every branch; null when Admin has no eligible Developer. */
    developer: invoicePortalEmail.nullable(),
    branches: z.array(branch).max(100),
    assignments: z.array(assignment).max(1200),
  })
  .superRefine(({ developer, branches, assignments }, ctx) => {
    const branchIds = new Set(branches.map((entry) => entry.id))
    if (branchIds.size !== branches.length) {
      ctx.addIssue({ code: 'custom', path: ['branches'], message: 'Duplicate branch' })
    }
    // Admin's own constraints keep one Owner and at most one Manager per
    // branch; the portal needs only one role per person and branch.
    const people = new Set<string>()
    const accountants = new Map<string, number>()
    for (const [index, entry] of assignments.entries()) {
      const person = `${entry.branchId}:${entry.email}`
      const count = (accountants.get(entry.branchId) ?? 0) + Number(entry.role === 'accountant')
      if (
        !branchIds.has(entry.branchId) ||
        people.has(person) ||
        entry.email === developer ||
        count > INVOICE_ACCOUNTANTS_PER_BRANCH
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['assignments', index],
          message: 'Unknown branch, a second role for one person, or too many accountants',
        })
      }
      people.add(person)
      accountants.set(entry.branchId, count)
    }
  })

export type InvoiceStaffRoster = z.infer<typeof invoiceStaffRosterSchema>
export type InvoiceRosterAssignment = InvoiceStaffRoster['assignments'][number]

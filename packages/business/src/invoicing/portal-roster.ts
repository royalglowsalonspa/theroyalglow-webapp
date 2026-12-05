/************************************************************
 * Module Name  : invoicing/portal-roster
 * Scope        : Business Logic — invoice portal access list
 *
 * Description  : Turns Admin's branch roles into the signed staff roster the
 *                invoice portal (invoice.theroyalglow.in) applies:
 *                - each branch's Owner and Manager;
 *                - its chartered accountants, read-only;
 *                - the Developer, owner-level at every branch.
 *                One person holds one role per branch: the higher role wins
 *                (Owner, then Manager, then accountant), and the Developer's
 *                address appears only as the Developer.
 ************************************************************/

import {
  INVOICE_ACCOUNTANTS_PER_BRANCH,
  type InvoicePortalRole,
  type InvoiceRosterAssignment,
  type InvoiceStaffRoster,
  invoicePortalEmail,
} from '@rgss/types'

export type InvoiceRosterInput = {
  source: string
  revision: number
  developerEmail: string | null
  branches: readonly {
    branchId: string
    name: string
    ownerEmail: string | null
    managerEmail: string | null
  }[]
  accountants: readonly { branchId: string; email: string }[]
}

const RANK: Record<InvoicePortalRole, number> = { owner: 0, manager: 1, accountant: 2 }

function address(value: string | null | undefined): string | null {
  const parsed = invoicePortalEmail.safeParse(value ?? undefined)
  return parsed.success ? parsed.data : null
}

/** The roster body for `input`, before schema validation and signing. */
export function buildInvoiceStaffRoster(input: InvoiceRosterInput): InvoiceStaffRoster {
  const developer = address(input.developerEmail)
  const known = new Set(input.branches.map((entry) => entry.branchId))
  const chosen = new Map<string, InvoiceRosterAssignment>()
  const accountantCount = new Map<string, number>()

  const offer = (branchId: string, email: string | null, role: InvoicePortalRole) => {
    if (!email || email === developer || !known.has(branchId)) return
    const key = `${branchId}\u0000${email}`
    const held = chosen.get(key)
    if (held && RANK[held.role] <= RANK[role]) return
    if (role === 'accountant') {
      const count = accountantCount.get(branchId) ?? 0
      if (count >= INVOICE_ACCOUNTANTS_PER_BRANCH) return
      accountantCount.set(branchId, count + 1)
    }
    if (held?.role === 'accountant') {
      accountantCount.set(branchId, (accountantCount.get(branchId) ?? 1) - 1)
    }
    chosen.set(key, { branchId, email, role })
  }

  for (const entry of input.branches) {
    offer(entry.branchId, address(entry.ownerEmail), 'owner')
    offer(entry.branchId, address(entry.managerEmail), 'manager')
  }
  for (const entry of input.accountants) {
    offer(entry.branchId, address(entry.email), 'accountant')
  }

  const assignments = [...chosen.values()].sort(
    (a, b) =>
      a.branchId.localeCompare(b.branchId) ||
      RANK[a.role] - RANK[b.role] ||
      a.email.localeCompare(b.email),
  )
  return {
    version: 2,
    type: 'staff.roster',
    source: input.source,
    revision: input.revision,
    developer,
    branches: [...input.branches]
      .sort((a, b) => a.branchId.localeCompare(b.branchId))
      .map((entry) => ({
        id: entry.branchId,
        name: entry.name.trim().slice(0, 120) || entry.branchId,
      })),
    assignments,
  }
}

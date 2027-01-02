import { INVOICE_ACCOUNTANTS_PER_BRANCH, invoiceStaffRosterSchema } from '@rgss/types'
import { describe, expect, it } from 'vitest'
import { buildInvoiceStaffRoster, type InvoiceRosterInput } from './portal-roster'

const base: InvoiceRosterInput = {
  source: 'production',
  revision: 42,
  developerEmail: 'katbose.dev@gmail.com',
  branches: [
    {
      branchId: 'branch_rayasandra',
      name: 'Rayasandra',
      ownerEmail: 'royalglowsalonspa@gmail.com',
      managerEmail: 'manager@gmail.com',
    },
    {
      branchId: 'branch_marathahalli',
      name: 'Marathahalli',
      ownerEmail: 'royalglowsalonspa@gmail.com',
      managerEmail: null,
    },
  ],
  accountants: [{ branchId: 'branch_rayasandra', email: 'CA@Firm.example ' }],
}

describe('buildInvoiceStaffRoster', () => {
  it('sends each branch with its Owner, Manager and accountants, and the Developer', () => {
    const roster = buildInvoiceStaffRoster(base)
    expect(invoiceStaffRosterSchema.safeParse(roster).success).toBe(true)
    expect(roster).toEqual({
      version: 2,
      type: 'staff.roster',
      source: 'production',
      revision: 42,
      developer: 'katbose.dev@gmail.com',
      branches: [
        { id: 'branch_marathahalli', name: 'Marathahalli' },
        { id: 'branch_rayasandra', name: 'Rayasandra' },
      ],
      assignments: [
        { branchId: 'branch_marathahalli', email: 'royalglowsalonspa@gmail.com', role: 'owner' },
        { branchId: 'branch_rayasandra', email: 'royalglowsalonspa@gmail.com', role: 'owner' },
        { branchId: 'branch_rayasandra', email: 'manager@gmail.com', role: 'manager' },
        { branchId: 'branch_rayasandra', email: 'ca@firm.example', role: 'accountant' },
      ],
    })
  })

  it('keeps the higher role when one person holds two at a branch', () => {
    const roster = buildInvoiceStaffRoster({
      ...base,
      accountants: [
        { branchId: 'branch_rayasandra', email: 'manager@gmail.com' },
        { branchId: 'branch_rayasandra', email: 'royalglowsalonspa@gmail.com' },
      ],
    })
    expect(roster.assignments.filter((a) => a.branchId === 'branch_rayasandra')).toEqual([
      { branchId: 'branch_rayasandra', email: 'royalglowsalonspa@gmail.com', role: 'owner' },
      { branchId: 'branch_rayasandra', email: 'manager@gmail.com', role: 'manager' },
    ])
  })

  it('lists the Developer only as the Developer', () => {
    const roster = buildInvoiceStaffRoster({
      ...base,
      accountants: [{ branchId: 'branch_marathahalli', email: 'KatBose.Dev@gmail.com' }],
    })
    expect(roster.assignments.some((a) => a.email === 'katbose.dev@gmail.com')).toBe(false)
    expect(invoiceStaffRosterSchema.safeParse(roster).success).toBe(true)
  })

  it('skips unusable addresses, unknown branches and accountants over the cap', () => {
    const roster = buildInvoiceStaffRoster({
      ...base,
      developerEmail: 'not an email',
      accountants: [
        { branchId: 'branch_gone', email: 'ca@firm.example' },
        ...Array.from({ length: INVOICE_ACCOUNTANTS_PER_BRANCH + 2 }, (_, index) => ({
          branchId: 'branch_marathahalli',
          email: `ca${String(index).padStart(2, '0')}@firm.example`,
        })),
      ],
    })
    expect(roster.developer).toBeNull()
    const accountants = roster.assignments.filter((a) => a.role === 'accountant')
    expect(accountants.filter((a) => a.branchId === 'branch_marathahalli')).toHaveLength(
      INVOICE_ACCOUNTANTS_PER_BRANCH,
    )
    expect(accountants.some((a) => a.branchId === 'branch_gone')).toBe(false)
    expect(invoiceStaffRosterSchema.safeParse(roster).success).toBe(true)
  })
})

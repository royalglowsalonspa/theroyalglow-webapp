/************************************************************
 * Module Name  : GET|POST|DELETE|PATCH /api/invoice-access
 * Scope        : API — invoice portal access at the active branch
 *
 * Description  : What the admin portal manages for invoice.theroyalglow.in at
 *                the active branch. The branch's Owner and the Developer add
 *                and remove its chartered accountants (read-only portal
 *                access, no admin portal access). The Developer also decides
 *                whether the invoice portal emails the branch's customer
 *                invoices. Every change is pushed to the portal at once.
 *
 * Features / Functionality :
 * - GET    → { branch, owner, manager, developer, accountants, automaticEmailFrom, can }
 * - POST   { branchId, email, name? } → { outcome: 'added' | 'unchanged' }
 * - DELETE { branchId, email }        → { removed }
 * - PATCH  { branchId, automaticEmail } → { automaticEmailFrom } (Developer)
 *
 * Notes        : Owner of the active branch, or the Developer, re-read on
 *                every call. Writes carry the branch the page was rendered for.
 ************************************************************/

import {
  addBranchAccountant,
  getInvoicePortalBranchAccess,
  getInvoicePortalLeaders,
  removeBranchAccountant,
  setInvoiceAutomaticEmail,
} from '@rgss/db/queries'
import { badRequest, conflict, ERROR_CODES, notFound } from '@rgss/errors'
import {
  INVOICE_ACCOUNTANTS_PER_BRANCH,
  invoiceAccountantAddSchema,
  invoiceAccountantRemoveSchema,
  invoiceAutomaticEmailSchema,
} from '@rgss/types'
import { assertRenderedBranch, requireBranchRole } from '@/lib/api/branch-context'
import { apiSuccess, withErrorHandler } from '@/lib/api/error-handler'
import { queueInvoiceAccessSync } from '@/lib/invoices/staff-roster'

async function readBody(req: Request): Promise<unknown> {
  return req.json().catch(() => null)
}

export const GET = withErrorHandler(async () => {
  const ctx = await requireBranchRole('owner')
  const branchId = ctx.branch.id
  const [leaders, access] = await Promise.all([
    getInvoicePortalLeaders(branchId),
    getInvoicePortalBranchAccess(branchId),
  ])
  return apiSuccess({
    branch: { id: branchId, name: ctx.branch.name },
    owner: leaders.owner,
    manager: leaders.manager,
    // Only the Developer is told who the Developer is.
    developer: ctx.branch.role === 'developer' ? leaders.developer : null,
    accountants: access.accountants,
    accountantLimit: INVOICE_ACCOUNTANTS_PER_BRANCH,
    automaticEmailFrom: access.automaticEmailFrom,
    can: {
      manageAccountants: true,
      manageEmail: ctx.branch.role === 'developer',
    },
  })
})

export const POST = withErrorHandler(async (req: Request) => {
  const ctx = await requireBranchRole('owner')
  const parsed = invoiceAccountantAddSchema.safeParse(await readBody(req))
  if (!parsed.success) {
    throw badRequest('Enter the Google email address the accountant signs in with.', {
      ...parsed.error.flatten().fieldErrors,
    })
  }
  assertRenderedBranch(ctx, parsed.data.branchId)
  const { email, name } = parsed.data

  const leaders = await getInvoicePortalLeaders(ctx.branch.id)
  const taken = [
    [leaders.owner, 'Owner'],
    [leaders.manager, 'Manager'],
    [leaders.developer, 'Developer'],
  ] as const
  for (const [person, role] of taken) {
    if (person && person.email.trim().toLowerCase() === email) {
      throw conflict(
        ERROR_CODES.CONFLICT,
        `${email} is this branch's ${role} and already has more access to the invoice portal.`,
      )
    }
  }

  const outcome = await addBranchAccountant({
    branchId: ctx.branch.id,
    email,
    name,
    actorId: ctx.session.user.id,
  })
  if (outcome === 'limit') {
    throw conflict(
      ERROR_CODES.CONFLICT,
      `A branch can give at most ${INVOICE_ACCOUNTANTS_PER_BRANCH} accountants access. Remove one first.`,
    )
  }
  if (outcome === 'added') await queueInvoiceAccessSync()
  return apiSuccess({ outcome }, undefined, outcome === 'added' ? 201 : 200)
})

export const DELETE = withErrorHandler(async (req: Request) => {
  const ctx = await requireBranchRole('owner')
  const parsed = invoiceAccountantRemoveSchema.safeParse(await readBody(req))
  if (!parsed.success) {
    throw badRequest('Invalid request data', parsed.error.flatten().fieldErrors)
  }
  assertRenderedBranch(ctx, parsed.data.branchId)
  const removed = await removeBranchAccountant({
    branchId: ctx.branch.id,
    email: parsed.data.email,
    actorId: ctx.session.user.id,
  })
  if (!removed) throw notFound('That accountant has no access to this branch.')
  await queueInvoiceAccessSync()
  return apiSuccess({ removed })
})

// Only the Developer decides who emails the branch's customer invoices.
export const PATCH = withErrorHandler(async (req: Request) => {
  const ctx = await requireBranchRole('developer')
  const parsed = invoiceAutomaticEmailSchema.safeParse(await readBody(req))
  if (!parsed.success) {
    throw badRequest('Invalid request data', parsed.error.flatten().fieldErrors)
  }
  assertRenderedBranch(ctx, parsed.data.branchId)
  const automaticEmailFrom = await setInvoiceAutomaticEmail({
    branchId: ctx.branch.id,
    enabled: parsed.data.automaticEmail,
    actorId: ctx.session.user.id,
  })
  return apiSuccess({ automaticEmailFrom })
})

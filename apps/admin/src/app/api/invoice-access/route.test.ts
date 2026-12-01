// @vitest-environment node
/************************************************************
 * Module Name  : invoice-access route.test
 * Scope        : API — invoice portal access at the active branch
 *
 * Description  : The branch's Owner and the Developer add and remove the
 *                branch's chartered accountants; only the Developer moves its
 *                customer invoice emails to the invoice portal. A stale tab is
 *                refused, the branch's Owner, Manager or Developer can't be
 *                added as an accountant, and every change is pushed to the
 *                portal straight away.
 ************************************************************/

import { AppError, ERROR_CODES } from '@rgss/errors'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  requireBranchRole: vi.fn(),
  getInvoicePortalLeaders: vi.fn(),
  getInvoicePortalBranchAccess: vi.fn(),
  addBranchAccountant: vi.fn(),
  removeBranchAccountant: vi.fn(),
  setInvoiceAutomaticEmail: vi.fn(),
  queueInvoiceAccessSync: vi.fn(),
}))

vi.mock('@/lib/api/branch-context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/branch-context')>()
  return { ...actual, requireBranchRole: mocks.requireBranchRole }
})
vi.mock('@/lib/invoices/staff-roster', () => ({
  queueInvoiceAccessSync: mocks.queueInvoiceAccessSync,
}))
vi.mock('@rgss/db/queries', () => ({
  getInvoicePortalLeaders: mocks.getInvoicePortalLeaders,
  getInvoicePortalBranchAccess: mocks.getInvoicePortalBranchAccess,
  addBranchAccountant: mocks.addBranchAccountant,
  removeBranchAccountant: mocks.removeBranchAccountant,
  setInvoiceAutomaticEmail: mocks.setInvoiceAutomaticEmail,
}))

import { DELETE, GET, PATCH, POST } from './route'

const person = (id: string, email: string) => ({ id, name: id, email, phone: null })

function actAs(role: 'owner' | 'developer' | 'manager') {
  if (role === 'manager') {
    mocks.requireBranchRole.mockRejectedValue(
      new AppError({ code: ERROR_CODES.FORBIDDEN, message: 'No', statusCode: 403 }),
    )
    return
  }
  mocks.requireBranchRole.mockImplementation(async (minRole: string) => {
    if (minRole === 'developer' && role !== 'developer') {
      throw new AppError({ code: ERROR_CODES.FORBIDDEN, message: 'No', statusCode: 403 })
    }
    return {
      session: { user: { id: role === 'developer' ? 'dev1' : 'own1' } },
      branch: { id: 'rs', name: 'Rayasandra', code: 'RS', status: 'operational', role },
    }
  })
}

const call = (method: string, body?: unknown) =>
  new Request('https://admin.theroyalglow.in/api/invoice-access', {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

beforeEach(() => {
  vi.clearAllMocks()
  actAs('owner')
  mocks.getInvoicePortalLeaders.mockResolvedValue({
    owner: person('own1', 'royalglowsalonspa@gmail.com'),
    manager: person('mgr1', 'manager@gmail.com'),
    developer: person('dev1', 'katbose.dev@gmail.com'),
  })
  mocks.getInvoicePortalBranchAccess.mockResolvedValue({
    accountants: [{ email: 'ca@firm.example', name: 'Firm', createdAt: new Date(0) }],
    automaticEmailFrom: null,
  })
  mocks.addBranchAccountant.mockResolvedValue('added')
  mocks.removeBranchAccountant.mockResolvedValue(true)
  mocks.setInvoiceAutomaticEmail.mockResolvedValue(new Date('2026-12-01T00:00:00Z'))
})

describe('GET /api/invoice-access', () => {
  it('shows the Owner the branch access without naming the Developer', async () => {
    const body = await (await GET(call('GET'))).json()
    expect(mocks.requireBranchRole).toHaveBeenCalledWith('owner')
    expect(body.data).toMatchObject({
      branch: { id: 'rs', name: 'Rayasandra' },
      owner: { email: 'royalglowsalonspa@gmail.com' },
      manager: { email: 'manager@gmail.com' },
      developer: null,
      accountants: [{ email: 'ca@firm.example', name: 'Firm' }],
      automaticEmailFrom: null,
      can: { manageAccountants: true, manageEmail: false },
    })
  })

  it('lets the Developer manage the invoice email hand-off', async () => {
    actAs('developer')
    const body = await (await GET(call('GET'))).json()
    expect(body.data.developer).toMatchObject({ email: 'katbose.dev@gmail.com' })
    expect(body.data.can).toEqual({ manageAccountants: true, manageEmail: true })
  })

  it('refuses a Manager', async () => {
    actAs('manager')
    expect((await GET(call('GET'))).status).toBe(403)
  })
})

describe('POST /api/invoice-access', () => {
  it('adds an accountant by any Google address and pushes the change', async () => {
    const response = await POST(call('POST', { branchId: 'rs', email: ' CA2@Firm.Example ' }))
    expect(response.status).toBe(201)
    expect(mocks.addBranchAccountant).toHaveBeenCalledWith({
      branchId: 'rs',
      email: 'ca2@firm.example',
      name: null,
      actorId: 'own1',
    })
    expect(mocks.queueInvoiceAccessSync).toHaveBeenCalledOnce()
  })

  it('pushes nothing when the accountant already has access', async () => {
    mocks.addBranchAccountant.mockResolvedValue('unchanged')
    const response = await POST(call('POST', { branchId: 'rs', email: 'ca@firm.example' }))
    expect(response.status).toBe(200)
    expect(mocks.queueInvoiceAccessSync).not.toHaveBeenCalled()
  })

  it.each(['royalglowsalonspa@gmail.com', 'Manager@gmail.com', 'katbose.dev@gmail.com'])(
    'refuses to add %s, who already has more access',
    async (email) => {
      const response = await POST(call('POST', { branchId: 'rs', email }))
      expect(response.status).toBe(409)
      expect(mocks.addBranchAccountant).not.toHaveBeenCalled()
    },
  )

  it('refuses a full branch', async () => {
    mocks.addBranchAccountant.mockResolvedValue('limit')
    const response = await POST(call('POST', { branchId: 'rs', email: 'eleventh@firm.example' }))
    expect(response.status).toBe(409)
    expect(mocks.queueInvoiceAccessSync).not.toHaveBeenCalled()
  })

  it('refuses an invalid address and a tab rendered for another branch', async () => {
    expect((await POST(call('POST', { branchId: 'rs', email: 'not-an-email' }))).status).toBe(400)
    expect((await POST(call('POST', { branchId: 'mh', email: 'ca@firm.example' }))).status).toBe(
      409,
    )
    expect(mocks.addBranchAccountant).not.toHaveBeenCalled()
  })
})

describe('DELETE /api/invoice-access', () => {
  it('removes an accountant and pushes the change', async () => {
    const response = await DELETE(call('DELETE', { branchId: 'rs', email: 'CA@firm.example' }))
    expect(response.status).toBe(200)
    expect(mocks.removeBranchAccountant).toHaveBeenCalledWith({
      branchId: 'rs',
      email: 'ca@firm.example',
      actorId: 'own1',
    })
    expect(mocks.queueInvoiceAccessSync).toHaveBeenCalledOnce()
  })

  it('answers 404 for someone without access', async () => {
    mocks.removeBranchAccountant.mockResolvedValue(false)
    const response = await DELETE(call('DELETE', { branchId: 'rs', email: 'nobody@firm.example' }))
    expect(response.status).toBe(404)
    expect(mocks.queueInvoiceAccessSync).not.toHaveBeenCalled()
  })
})

describe('PATCH /api/invoice-access', () => {
  it('is for the Developer only', async () => {
    const response = await PATCH(call('PATCH', { branchId: 'rs', automaticEmail: true }))
    expect(response.status).toBe(403)
    expect(mocks.setInvoiceAutomaticEmail).not.toHaveBeenCalled()
  })

  it('moves the branch invoice emails to the invoice portal from now', async () => {
    actAs('developer')
    const response = await PATCH(call('PATCH', { branchId: 'rs', automaticEmail: true }))
    expect(response.status).toBe(200)
    expect(mocks.setInvoiceAutomaticEmail).toHaveBeenCalledWith({
      branchId: 'rs',
      enabled: true,
      actorId: 'dev1',
    })
    expect((await response.json()).data.automaticEmailFrom).toBe('2026-12-01T00:00:00.000Z')
  })
})

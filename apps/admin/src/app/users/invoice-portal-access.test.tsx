/************************************************************
 * Module Name  : InvoicePortalAccess (component test)
 * Scope        : Admin Portal — Users & Roles, invoice portal panel
 *
 * Description  : The panel lists who can use the invoice portal for the
 *                active branch. The Owner adds a chartered accountant by
 *                Google address and removes one after a confirmation; only
 *                the Developer sees the customer invoice email switch.
 ************************************************************/

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/admin/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}))

import { InvoicePortalAccess } from './invoice-portal-access'

const ACCESS = {
  branch: { id: 'rs', name: 'Rayasandra' },
  owner: { id: 'own1', name: 'Roshini', email: 'royalglowsalonspa@gmail.com' },
  manager: { id: 'mgr1', name: 'Manish', email: 'manager@gmail.com' },
  developer: null,
  accountants: [
    { email: 'ca@firm.example', name: 'Sharma & Co', createdAt: '2026-11-30T06:30:00Z' },
  ],
  accountantLimit: 10,
  automaticEmailFrom: null,
  can: { manageAccountants: true, manageEmail: false },
}

function ok(data: unknown): Response {
  return { ok: true, status: 200, json: async () => ({ success: true, data }) } as Response
}

type Init = { method?: string; body?: string }
function stubApi(data: unknown = ACCESS, write: Response = ok({ outcome: 'added' })) {
  const fetchMock = vi.fn((_url: string, init?: Init) =>
    Promise.resolve(init?.method ? write : ok(data)),
  )
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}
const writes = (fetchMock: ReturnType<typeof stubApi>) =>
  fetchMock.mock.calls
    .filter(([, init]) => init?.method)
    .map(([, init]) => ({ method: init?.method, body: JSON.parse(init?.body ?? '{}') }))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('InvoicePortalAccess', () => {
  it('shows the role holders and the read-only accountants', async () => {
    stubApi()
    render(<InvoicePortalAccess />)
    const panel = await screen.findByRole('region', { name: 'Invoice portal' })
    expect(await within(panel).findByText('royalglowsalonspa@gmail.com')).toBeInTheDocument()
    expect(within(panel).getByText('manager@gmail.com')).toBeInTheDocument()
    expect(within(panel).getByText('Sharma & Co')).toBeInTheDocument()
    expect(within(panel).getByText(/Read-only/)).toBeInTheDocument()
    expect(within(panel).queryByText(/Customer invoice emails/)).not.toBeInTheDocument()
  })

  it('adds an accountant with the rendered branch', async () => {
    const fetchMock = stubApi()
    render(<InvoicePortalAccess />)
    fireEvent.change(await screen.findByLabelText('Google email address'), {
      target: { value: 'partner@firm.example' },
    })
    fireEvent.change(screen.getByLabelText('Name or firm (optional)'), {
      target: { value: 'Partner' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Add accountant' }))
    await waitFor(() =>
      expect(writes(fetchMock)).toEqual([
        {
          method: 'POST',
          body: { branchId: 'rs', email: 'partner@firm.example', name: 'Partner' },
        },
      ]),
    )
  })

  it('removes an accountant only after the confirmation', async () => {
    const fetchMock = stubApi(ACCESS, ok({ removed: true }))
    render(<InvoicePortalAccess />)
    fireEvent.click(await screen.findByRole('button', { name: 'Remove ca@firm.example' }))
    expect(writes(fetchMock)).toEqual([])
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }))
    await waitFor(() =>
      expect(writes(fetchMock)).toEqual([
        { method: 'DELETE', body: { branchId: 'rs', email: 'ca@firm.example' } },
      ]),
    )
  })

  it('lets the Developer move invoice emails to the invoice portal', async () => {
    const fetchMock = stubApi(
      {
        ...ACCESS,
        developer: { id: 'dev1', name: 'Bose', email: 'katbose.dev@gmail.com' },
        can: { manageAccountants: true, manageEmail: true },
      },
      ok({ automaticEmailFrom: '2026-12-01T00:00:00Z' }),
    )
    render(<InvoicePortalAccess />)
    expect(await screen.findByText('katbose.dev@gmail.com')).toBeInTheDocument()
    expect(screen.getByText(/The admin portal emails invoices for this branch/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Send from the invoice portal' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Switch' }))
    await waitFor(() =>
      expect(writes(fetchMock)).toEqual([
        { method: 'PATCH', body: { branchId: 'rs', automaticEmail: true } },
      ]),
    )
  })

  it('stops offering more accountants at the branch limit', async () => {
    stubApi({ ...ACCESS, accountantLimit: 1 })
    render(<InvoicePortalAccess />)
    expect(await screen.findByText(/is the most a branch can add/)).toBeInTheDocument()
    expect(screen.queryByLabelText('Google email address')).not.toBeInTheDocument()
  })
})

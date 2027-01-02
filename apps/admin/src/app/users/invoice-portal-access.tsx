/************************************************************
 * Module Name  : Invoice portal access
 * Scope        : Admin Portal — Users & Roles, invoice.theroyalglow.in
 *
 * Description  : Who can use the invoice portal for the active branch. The
 *                branch's Owner and Manager come from their roles above, and
 *                the Developer sees every branch. Here the Owner or the
 *                Developer adds and removes chartered accountants (read-only,
 *                no admin portal access), and the Developer chooses whether
 *                the invoice portal emails the branch's customer invoices.
 *
 * Responsibilities :
 * - GET /api/invoice-access for the panel
 * - POST/DELETE /api/invoice-access to add or remove an accountant
 * - PATCH /api/invoice-access to move invoice emails (Developer)
 *
 * Notes        : Every request sends the branch the panel was rendered for;
 *                the server re-checks the role. Changes reach the invoice
 *                portal within a minute.
 ************************************************************/

'use client'

import { FileText, Mail, Trash2 } from 'lucide-react'
import { useId, useState } from 'react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Icon } from '@/components/ui/icon'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ErrorState } from '@/components/ui/state/error-state'
import { Skeleton } from '@/components/ui/state/skeleton'
import { useAsyncData } from '@/components/ui/use-async-data'
import { formatDateTimeIST } from '@/lib/admin/format'
import { toast } from '@/lib/admin/toast'

interface Person {
  id: string
  name: string
  email: string
}

interface Accountant {
  email: string
  name: string | null
  createdAt: string
}

/** GET /api/invoice-access */
interface InvoiceAccess {
  branch: { id: string; name: string }
  owner: Person | null
  manager: Person | null
  developer: Person | null
  accountants: Accountant[]
  accountantLimit: number
  automaticEmailFrom: string | null
  can: { manageAccountants: boolean; manageEmail: boolean }
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init)
  const json = await res.json().catch(() => null)
  if (!res.ok || !json?.success) {
    throw new Error(json?.error?.message ?? 'Something went wrong. Please try again.')
  }
  return json.data as T
}

const send = (method: 'POST' | 'DELETE' | 'PATCH', body: unknown) =>
  api('/api/invoice-access', {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

const fetchAccess = () => api<InvoiceAccess>('/api/invoice-access')

export function InvoicePortalAccess() {
  const { state, retry } = useAsyncData(fetchAccess)

  return (
    <section
      aria-labelledby="invoice-portal-heading"
      className="space-y-4 rounded-cards border border-cloud-gray bg-canvas-white p-4"
    >
      <div>
        <h2
          id="invoice-portal-heading"
          className="flex items-center gap-2 font-display text-lg tracking-tight text-cocoa-dark"
        >
          <Icon icon={FileText} decorative size={18} className="text-warm-gray" />
          Invoice portal
        </h2>
        <p className="font-sans text-xs text-dusty-gray">
          invoice.theroyalglow.in holds this branch&apos;s invoices, GST reports and finance
          records. People sign in there with Google.
        </p>
      </div>

      {state.status === 'loading' ? (
        <Skeleton rows={2} variant="table" />
      ) : state.status === 'error' ? (
        <ErrorState message={state.message} onRetry={retry} />
      ) : (
        <>
          <WhoHasAccess access={state.data} />
          <Accountants access={state.data} onChanged={retry} />
          {state.data.can.manageEmail ? (
            <InvoiceEmails access={state.data} onChanged={retry} />
          ) : null}
        </>
      )}
    </section>
  )
}

/* ── People with access through their role ─────────────────────────────── */

function WhoHasAccess({ access }: { access: InvoiceAccess }) {
  const rows: [string, string, Person | null][] = [
    ['Owner', 'Everything for this branch, including approvals.', access.owner],
    ['Manager', 'Invoices and daily finance work; no approvals.', access.manager],
  ]
  if (access.developer) {
    rows.push(['Developer', 'Everything, at every branch.', access.developer])
  }
  return (
    <dl className="grid gap-2 sm:grid-cols-[auto_minmax(0,1fr)] sm:gap-x-4">
      {rows.map(([role, scope, person]) => (
        <div key={role} className="contents">
          <dt className="font-ui text-xs font-medium text-cocoa-dark">{role}</dt>
          <dd className="font-sans text-xs text-warm-gray">
            <span className="text-cocoa-dark">{person ? person.email : `No ${role} yet`}</span>
            {' · '}
            {scope}
          </dd>
        </div>
      ))}
    </dl>
  )
}

/* ── Chartered accountants ─────────────────────────────────────────────── */

function Accountants({ access, onChanged }: { access: InvoiceAccess; onChanged: () => void }) {
  const emailId = useId()
  const nameId = useId()
  const [email, setEmail] = useState('')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [removing, setRemoving] = useState<Accountant | null>(null)
  const full = access.accountants.length >= access.accountantLimit

  const add = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const result = await send('POST', {
        branchId: access.branch.id,
        email,
        name: name.trim() || null,
      })
      const outcome = (result as { outcome?: string }).outcome
      toast.success(
        outcome === 'unchanged'
          ? `${email.trim()} already has access.`
          : `${email.trim()} can now view ${access.branch.name}'s invoices and reports.`,
      )
      setEmail('')
      setName('')
      onChanged()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Could not add the accountant.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3 border-t border-cloud-gray pt-4">
      <div>
        <h3 className="font-ui text-sm font-medium text-cocoa-dark">Chartered accountants</h3>
        <p className="font-sans text-xs text-dusty-gray">
          Read-only: they can view and download this branch&apos;s invoices, GST reports and finance
          records, and cannot change anything. They don&apos;t get the admin portal.
        </p>
      </div>

      {access.accountants.length ? (
        <ul className="divide-y divide-cloud-gray rounded-cards border border-cloud-gray">
          {access.accountants.map((accountant) => (
            <li
              key={accountant.email}
              className="flex items-center justify-between gap-3 px-3 py-2"
            >
              <span className="min-w-0">
                <span className="block truncate font-sans text-sm text-cocoa-dark">
                  {accountant.name ?? accountant.email}
                </span>
                <span className="block truncate font-sans text-xs text-dusty-gray">
                  {accountant.name ? `${accountant.email} · ` : ''}Added{' '}
                  {formatDateTimeIST(accountant.createdAt)}
                </span>
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setRemoving(accountant)}
                aria-label={`Remove ${accountant.email}`}
              >
                <Icon icon={Trash2} decorative size={14} />
                Remove
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="font-sans text-sm text-dusty-gray">No accountant has access yet.</p>
      )}

      {full ? (
        <p className="font-sans text-xs text-warm-gray">
          {access.accountantLimit} accountants is the most a branch can add. Remove one to add
          another.
        </p>
      ) : (
        <form onSubmit={add} className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_auto]">
          <div className="space-y-1">
            <Label htmlFor={emailId}>Google email address</Label>
            <Input
              id={emailId}
              type="email"
              required
              maxLength={254}
              autoComplete="off"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              aria-describedby={error ? `${emailId}-error` : undefined}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={nameId}>Name or firm (optional)</Label>
            <Input
              id={nameId}
              maxLength={120}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="flex items-end">
            <Button type="submit" disabled={busy || !email.trim()}>
              {busy ? 'Adding…' : 'Add accountant'}
            </Button>
          </div>
          {error ? (
            <p
              id={`${emailId}-error`}
              role="alert"
              className="font-sans text-sm text-error sm:col-span-3"
            >
              {error}
            </p>
          ) : null}
        </form>
      )}

      {removing ? (
        <RemoveAccountant
          access={access}
          accountant={removing}
          onCancel={() => setRemoving(null)}
          onDone={() => {
            setRemoving(null)
            onChanged()
          }}
        />
      ) : null}
    </div>
  )
}

function RemoveAccountant({
  access,
  accountant,
  onCancel,
  onDone,
}: {
  access: InvoiceAccess
  accountant: Accountant
  onCancel: () => void
  onDone: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const confirm = async () => {
    setBusy(true)
    setError(null)
    try {
      await send('DELETE', { branchId: access.branch.id, email: accountant.email })
      toast.success(`${accountant.email} no longer has access to ${access.branch.name}.`)
      onDone()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Could not remove the accountant.')
      setBusy(false)
    }
  }
  return (
    <AlertDialog open onOpenChange={(open) => !open && !busy && onCancel()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="font-display tracking-tight text-cocoa-dark">
            Remove {accountant.email}?
          </AlertDialogTitle>
          <AlertDialogDescription>
            They stop seeing {access.branch.name}&apos;s invoices and reports within a minute. Files
            they already downloaded stay with them.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {error ? (
          <p className="font-sans text-sm text-error" role="alert">
            {error}
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={busy}
            onClick={(event) => {
              event.preventDefault()
              confirm()
            }}
            className="bg-error text-canvas-white hover:bg-error/90"
          >
            {busy ? 'Removing…' : 'Remove'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/* ── Customer invoice emails (Developer) ───────────────────────────────── */

function InvoiceEmails({ access, onChanged }: { access: InvoiceAccess; onChanged: () => void }) {
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const portal = access.automaticEmailFrom !== null

  const change = async () => {
    setBusy(true)
    try {
      await send('PATCH', { branchId: access.branch.id, automaticEmail: !portal })
      toast.success(
        portal
          ? `The admin portal emails ${access.branch.name}'s new invoices again.`
          : `The invoice portal now emails ${access.branch.name}'s new invoices.`,
      )
      setConfirming(false)
      onChanged()
    } catch (err: unknown) {
      toast.error(
        'Could not change who sends invoices',
        err instanceof Error ? err.message : undefined,
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3 border-t border-cloud-gray pt-4">
      <div>
        <h3 className="flex items-center gap-2 font-ui text-sm font-medium text-cocoa-dark">
          <Icon icon={Mail} decorative size={14} className="text-warm-gray" />
          Customer invoice emails
        </h3>
        <p className="font-sans text-xs text-dusty-gray">
          {portal
            ? `The invoice portal emails the PDF of every paid service and membership invoice issued since ${formatDateTimeIST(access.automaticEmailFrom as string)}.`
            : 'The admin portal emails invoices for this branch.'}{' '}
          Invoices with provisional tax rates and membership session records are not emailed.
        </p>
      </div>
      <Button type="button" variant="outline" onClick={() => setConfirming(true)}>
        {portal ? 'Send from the admin portal again' : 'Send from the invoice portal'}
      </Button>
      {confirming ? (
        <AlertDialog open onOpenChange={(open) => !open && !busy && setConfirming(false)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle className="font-display tracking-tight text-cocoa-dark">
                {portal
                  ? 'Send invoices from the admin portal again?'
                  : 'Send invoices from the invoice portal?'}
              </AlertDialogTitle>
              <AlertDialogDescription>
                This applies to invoices issued from now on at {access.branch.name}. Invoices
                already issued keep their sender, so no customer gets an invoice twice. Check the
                invoice portal&apos;s email is switched on before you switch.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
              <AlertDialogAction
                disabled={busy}
                onClick={(event) => {
                  event.preventDefault()
                  change()
                }}
              >
                {busy ? 'Saving…' : 'Switch'}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </div>
  )
}

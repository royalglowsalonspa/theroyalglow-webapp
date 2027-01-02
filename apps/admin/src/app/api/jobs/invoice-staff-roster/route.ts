/************************************************************
 * Module Name  : POST /api/jobs/invoice-staff-roster
 * Scope        : API — Background Jobs (invoice portal access)
 *
 * Description  : Publishes who may use invoice.theroyalglow.in: every
 *                branch's Owner, Manager and chartered accountants, and the
 *                Developer at every branch. Runs every 15 minutes and right
 *                after a role or accountant change (queueInvoiceAccessSync).
 *
 * Notes        : QStash retries a 5xx. A delivered or superseded roster is 200.
 ************************************************************/

import { publishInvoiceStaffRoster, readInvoiceRosterConfig } from '@/lib/invoices/staff-roster'
import { verifyQStashSignature } from '@/lib/jobs/verify'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

export async function POST(req: Request): Promise<Response> {
  const jobBody = await req.text()
  if (!(await verifyQStashSignature(req, jobBody))) {
    return new Response('Unauthorized', { status: 401 })
  }

  const config = readInvoiceRosterConfig()
  if (config.status === 'disabled') return Response.json({ success: true, skipped: true })
  if (config.status !== 'ready') {
    return new Response('Invoice roster publisher unavailable', { status: 503 })
  }

  const result = await publishInvoiceStaffRoster(config)
  if (result.status === 'delivered') {
    return Response.json({
      success: true,
      branches: result.branches,
      assignments: result.assignments,
    })
  }
  return result.reason === 'rejected'
    ? new Response('Invoice roster delivery failed', { status: 502 })
    : new Response('Job failed', { status: 500 })
}

/************************************************************
 * Module Name  : route-policy (admin)
 * Scope        : API Infrastructure — route classification (multi-branch R2.5)
 *
 * Description  : Every admin API route and the authorization policy each of
 *                its methods follows. `route-policy.test.ts` reads the route
 *                files on disk and fails on a route or method missing here,
 *                an entry for a route that no longer exists, and a handler
 *                whose guard doesn't match its policy. Behaviour is proven by
 *                each route's own tests; this inventory keeps new entry points
 *                from arriving unclassified.
 *
 * Policies     :
 * - branch       : branch-owned records. requireBranchRole, queries scoped by
 *                  record and active branch together, rendered branch on writes
 * - people       : role and staff administration at the active branch
 * - shared_money : a shared record whose money and history are limited to the
 *                  active branch (R3.2); needs branch context too
 * - shared       : the same for every branch; no branch money in responses
 * - developer    : Developer only, across all branches
 * - settlement   : statements between branches (R10): the Owners of the two
 *                  branches and the Developer, whatever the active branch;
 *                  requireSettlementViewer, 404 for anyone else
 * - self         : the signed-in person's own data
 * - job          : QStash-signed; branch scope comes from the job's records
 * - portal       : signed by the invoice portal (verifyPortalCommand); branch
 *                  scope comes from the signed request and its records
 * - auth, health : Better Auth's handler; the unauthenticated health probe
 * - retired      : answers 410 Gone (catalogue writes moved to Payload CMS)
 ************************************************************/

export type RoutePolicy =
  | 'branch'
  | 'people'
  | 'shared_money'
  | 'shared'
  | 'developer'
  | 'settlement'
  | 'self'
  | 'job'
  | 'portal'
  | 'auth'
  | 'health'
  | 'retired'

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

/** A route's methods and their policies. */
export type RouteMethods = Partial<Record<HttpMethod, RoutePolicy>>

const job: RouteMethods = { POST: 'job' }

/**
 * Admin API routes, keyed by their folder under `src/app/api` (as Next.js
 * names them, `[id]` segments included).
 */
export const ADMIN_ROUTE_POLICIES = {
  'ably/token': { POST: 'branch' },
  'auth/[...all]': { GET: 'auth', POST: 'auth' },
  billing: { GET: 'branch' },
  'billing/[id]': { GET: 'branch' },
  'billing/[id]/pdf': { GET: 'branch' },
  bookings: { GET: 'branch' },
  'bookings/new': { POST: 'branch' },
  'bookings/[id]': { GET: 'branch', PATCH: 'branch' },
  'bookings/[id]/cancel': { POST: 'branch' },
  'bookings/[id]/complete': { POST: 'branch' },
  'bookings/[id]/noshow': { POST: 'branch' },
  'bookings/[id]/reschedule': { POST: 'branch' },
  'bookings/[id]/start': { POST: 'branch' },
  // The offers checkout can apply to the booking (offers.md).
  'bookings/[id]/offers': { GET: 'branch' },
  branches: { GET: 'shared', POST: 'developer' },
  'branches/owner-candidates': { GET: 'developer' },
  'branches/[id]': { PATCH: 'developer', DELETE: 'developer' },
  'branches/[id]/shutdown-check': { GET: 'developer' },
  // The Developer's catalogue drift report and resync (catalogue-resync.md).
  'catalogue-sync': { GET: 'developer', POST: 'developer' },
  closures: { GET: 'branch', POST: 'branch' },
  'closures/[id]': { DELETE: 'branch' },
  customers: { GET: 'shared_money' },
  'customers/[id]': { GET: 'shared_money', PATCH: 'shared_money' },
  'customers/[id]/notes': { POST: 'shared_money' },
  'customers/[id]/tags': { POST: 'shared' },
  'customers/[id]/tags/[tagId]': { DELETE: 'shared' },
  health: { GET: 'health' },
  integrations: { GET: 'developer' },
  // Invoice portal access at the active branch: its chartered accountants
  // (branch Owner or Developer) and who emails its invoices (Developer).
  'invoice-access': { GET: 'people', POST: 'people', DELETE: 'people', PATCH: 'people' },
  // Credit notes the invoice portal asks for after an Owner approves a refund.
  'invoice-portal/credit-notes': { POST: 'portal' },
  'invoice-reconciliation': { GET: 'developer', POST: 'developer' },
  'jobs/appointment-reminders': job,
  'jobs/birthday-emails': job,
  'jobs/customer-stats-reconcile': job,
  'jobs/daily-sales-report': job,
  // The hourly QStash schedule that publishes the default jobs (dispatch.ts).
  'jobs/dispatch': job,
  'jobs/gems-auto-expire': job,
  'jobs/gems-expiry-reminder': job,
  'jobs/invoice-pdf': job,
  'jobs/invoice-staff-roster': job,
  'jobs/invoice-outbox': job,
  'jobs/lead-followups': job,
  'jobs/membership-auto-expire': job,
  'jobs/membership-expired-notice': job,
  'jobs/membership-expiry': job,
  'jobs/membership-usage-nudges': job,
  'jobs/missing-manager-reminder': job,
  'jobs/monthly-gst-summary': job,
  'jobs/nightly-sales-summary': job,
  'jobs/noshow-check': job,
  'jobs/offer-auto-expire': job,
  'jobs/pending-booking-closeout': job,
  'jobs/realtime-revocations': job,
  'jobs/post-service-followup': job,
  'jobs/service-drift-reconcile': job,
  'jobs/session-cleanup': job,
  'jobs/settlement-close': job,
  'jobs/staff-overrun-check': job,
  'jobs/stale-booking-alert': job,
  'jobs/weekly-report': job,
  leads: { GET: 'branch', POST: 'branch' },
  'leads/[id]': { GET: 'branch', PATCH: 'branch' },
  'leads/[id]/move': { POST: 'branch' },
  'leads/[id]/notes': { POST: 'branch' },
  leave: { GET: 'branch' },
  'leave/[id]': { PATCH: 'branch' },
  logs: { GET: 'developer' },
  'me/branch': { GET: 'self', PUT: 'self' },
  'me/leave': { GET: 'self', POST: 'self' },
  'me/leave/[id]': { DELETE: 'self' },
  'me/schedule': { GET: 'self' },
  // Tiers are one shared list; writes are audited against the active branch.
  'membership-tiers': { GET: 'shared', POST: 'shared' },
  'membership-tiers/[id]': { PATCH: 'shared' },
  memberships: { GET: 'shared_money', POST: 'branch' },
  'memberships/[id]': { GET: 'shared_money' },
  // Cancelling stays with the selling branch (route inventory gap 5).
  'memberships/[id]/cancel': { POST: 'branch' },
  'memberships/[id]/sessions': { POST: 'branch' },
  'memberships/[id]/sessions/retrospective': { POST: 'branch' },
  'memberships/corrections': { POST: 'branch' },
  notifications: { GET: 'self', PATCH: 'self' },
  // Offers are edited in Payload (R4.6): the admin portal only reads them.
  offers: { GET: 'shared', POST: 'retired' },
  'offers/[id]': { GET: 'shared', PATCH: 'retired' },
  reports: { GET: 'branch' },
  schedule: { GET: 'branch', PUT: 'branch' },
  'service-categories': { GET: 'shared', POST: 'retired' },
  'service-categories/[id]': { PATCH: 'retired' },
  services: { GET: 'shared', POST: 'retired' },
  'services/all': { GET: 'shared' },
  'services/[id]': { PATCH: 'retired' },
  // The active branch's booking settings (R6.3) and the shared invoicing
  // switch: Developer only, requireBranchRole('developer').
  settings: { GET: 'branch', PUT: 'branch' },
  // Statements between branches (R10): the two branches' Owners and the
  // Developer; corrections are the Developer's alone.
  settlements: { GET: 'settlement' },
  'settlements/[id]': { GET: 'settlement' },
  'settlements/[id]/paid': { POST: 'settlement' },
  'settlements/entries/[id]/reverse': { POST: 'developer' },
  // Branch tax rates: records of the active branch that only the Developer
  // manages (TX-01); requireBranchRole('developer'), proven by the routes' tests.
  'tax-versions': { GET: 'branch', POST: 'branch' },
  'tax-versions/[id]': { PATCH: 'branch' },
  staff: { GET: 'branch', POST: 'people' },
  'staff/all': { GET: 'people' },
  'staff/candidates': { GET: 'people' },
  'staff/[id]': { GET: 'people', PATCH: 'people' },
  'staff/[id]/remove': { POST: 'people' },
  'staff/[id]/services': { PUT: 'people' },
  tags: { GET: 'shared', POST: 'shared' },
  users: { GET: 'people', POST: 'people' },
  'users/branch-roles': { GET: 'people' },
  waitlist: { GET: 'branch' },
  'waitlist/[id]': { PATCH: 'branch' },
} as const satisfies Record<string, RouteMethods>

export type AdminRoute = keyof typeof ADMIN_ROUTE_POLICIES

/** Policies that act on one active branch and so need its context. */
export const BRANCH_CONTEXT_POLICIES: ReadonlySet<RoutePolicy> = new Set([
  'branch',
  'people',
  'shared_money',
])

/************************************************************
 * Author       : KATABATHUNI BOSE
 * Date         : Created - 04-06-2026 & Updated - 05-12-2026
 *
 * Project      : theroyalglow-webapp
 * Module Name  : GET|POST /api/bookings
 * Scope        : API — Customer Booking
 *
 * Description  : Customer booking endpoints. GET returns the authenticated user's
 *                bookings; POST creates a new booking with full validation.
 *
 * Responsibilities :
 * - List authenticated customer's bookings (GET)
 * - Validate and create new bookings with service snapshots (POST)
 * - Enqueue triggered jobs (stale-pending alert, no-show check)
 *
 * Features / Functionality :
 * - The branch's own hours, lead time, booking window and per-customer
 *   booking limit decide the booking; it records the settings revision (R6.3)
 * - Multi-service booking with duration and pricing calculation
 * - Booking number generation (BK-{branch}-{YYMM}-{type}-{random})
 * - Auto staff assignment for pending bookings
 * - Triggered job enqueue (stale-booking-alert, noshow-check)
 *
 * Tech Stack   : Next.js 16 (Route Handler)
 * Layer        : API (Thin Orchestrator)
 *
 * Dependencies : @/lib/api/error-handler, @/lib/api/session, @/lib/jobs/enqueue,
 *                @rgss/business, @rgss/db/queries, @rgss/errors, @rgss/types
 *
 * Notes        :
 * - POST enqueues background jobs best-effort; failures never break booking creation.
 * - All prices are GST-inclusive in paise (integer math only).
 * - POST reads the branch, its closure and settings, the services and the
 *   customer's upcoming bookings in one round trip, then checks them in a
 *   fixed order (#339). Usually 5 sequential database round trips: profile,
 *   request replay, those reads, default staff, the write.
 ************************************************************/

import { createHash } from 'node:crypto'
import {
  addMinutesToTime,
  assertBookingCap,
  assertBranchOpenOn,
  assertServicesOfferedAt,
  assertSlotBookable,
  calculateBookingTotal,
  generateBookingNumber,
  istToday,
  noShowCheckDelaySeconds,
} from '@rgss/business'
import {
  countUpcomingBookingsAtBranch,
  createBookingWithServices,
  findCustomerBookingRequest,
  getBookingsByCustomer,
  getBranchById,
  getBranchPolicy,
  getClosureOn,
  getDefaultStaffForService,
  getServicesByIds,
} from '@rgss/db/queries'
import { badRequest, conflict, ERROR_CODES } from '@rgss/errors'
import { bookingStatusSchema, type CreateBookingInput, createBookingSchema } from '@rgss/types'
import { apiSuccess, withErrorHandler } from '@/lib/api/error-handler'
import { requireOnboardedCustomer, requireSession } from '@/lib/api/session'
import { settle, unwrap } from '@/lib/api/settled'
import { enqueueJob } from '@/lib/jobs/enqueue'
import { publishBookingEvent } from '@/lib/realtime/publish'

export const GET = withErrorHandler(async (req: Request) => {
  const session = await requireSession()

  // Optional ?status filter — validate against the lifecycle enum before use.
  const statusParam = new URL(req.url).searchParams.get('status')
  let statusFilter: ReturnType<typeof bookingStatusSchema.parse> | undefined
  if (statusParam !== null) {
    const parsedStatus = bookingStatusSchema.safeParse(statusParam)
    if (!parsedStatus.success) {
      throw badRequest('Invalid status filter.', parsedStatus.error.flatten().formErrors)
    }
    statusFilter = parsedStatus.data
  }

  const bookings = await getBookingsByCustomer(session.user.id, statusFilter)
  return apiSuccess({ bookings })
})

export const POST = withErrorHandler(async (req: Request) => {
  // HARD GATE: a booking may only exist for a customer whose profile is complete.
  // Phone, date of birth and gender are collected at /onboarding and live on
  // `customer_profile`; `booking.customer_id` FKs `user.id`, so without this
  // check the database would accept an appointment the salon cannot phone.
  // 403 ONBOARDING_REQUIRED — the client routes the customer to /onboarding.
  const session = await requireOnboardedCustomer()

  const body = await req.json()
  const parsed = createBookingSchema.safeParse(body)
  if (!parsed.success) {
    throw badRequest('Invalid request data', parsed.error.flatten().fieldErrors)
  }

  const input = parsed.data
  const customerId = session.user.id
  const request = input.idempotencyKey
    ? {
        key: input.idempotencyKey,
        fingerprint: createHash('sha256')
          .update(
            JSON.stringify([
              input.branchId,
              input.serviceType,
              input.bookingDate,
              input.startTime,
              [...new Set(input.serviceIds)],
              input.notes ?? null,
              input.leadId ?? null,
            ]),
          )
          .digest('hex'),
      }
    : undefined

  async function replay() {
    if (!request) return null
    const prior = await findCustomerBookingRequest(customerId, request.key)
    if (!prior) return null
    if (prior.fingerprint !== request.fingerprint) {
      throw conflict(
        ERROR_CODES.CONFLICT,
        'This booking request was already used with different details.',
      )
    }
    return apiSuccess({ id: prior.id, bookingNumber: prior.bookingNumber, status: 'pending' })
  }

  const previous = await replay()
  if (previous) return previous
  try {
    return await createCustomerBooking(input, customerId, request)
  } catch (error) {
    // A concurrent request can commit between the lookup and a mutable gate,
    // or win the request key when there is still room under the cap.
    const committed = await replay()
    if (committed) return committed
    throw error
  }
})

async function createCustomerBooking(
  input: CreateBookingInput,
  customerId: string,
  request?: { key: string; fingerprint: string },
) {
  const { branchId, serviceType, bookingDate, startTime, serviceIds, notes } = input
  const now = new Date()
  const uniqueServiceIds = [...new Set(serviceIds)]

  // Every read the checks below need, in one round trip (#339). A read's
  // error surfaces where its result is first used, so the checks refuse in
  // the same order, with the same errors, as when the reads ran one by one.
  const [branchRead, closureRead, policyRead, servicesRead, upcomingRead] = await Promise.all([
    settle(getBranchById(branchId)),
    settle(getClosureOn(branchId, bookingDate)),
    settle(getBranchPolicy(branchId)),
    settle(getServicesByIds(uniqueServiceIds)),
    settle(countUpcomingBookingsAtBranch(customerId, branchId, istToday(now))),
  ])

  // Branch must exist and be operational.
  const branch = unwrap(branchRead)
  if (!branch) {
    throw badRequest('Branch not found.')
  }
  if (branch.status !== 'operational') {
    throw badRequest('Selected branch is not accepting bookings.')
  }
  // ...and open that day: no booking on a holiday or closure (R1.8). Settings
  // that can't be read refuse first (409), as they did when both reads were
  // awaited together.
  const closure = unwrap(closureRead)
  const policy = unwrap(policyRead)
  assertBranchOpenOn(closure, branch.name, bookingDate)
  // The branch's own hours and booking rules decide the booking (R6.3).
  if (!policy) {
    throw badRequest('Branch not found.')
  }

  // Validate the services, looked up by their de-duplicated ids.
  const services = unwrap(servicesRead)

  if (services.length !== uniqueServiceIds.length) {
    throw badRequest('One or more selected services do not exist.')
  }
  if (services.some((s) => !s.isActive)) {
    throw badRequest('One or more selected services are not available.')
  }
  if (services.some((s) => s.serviceType !== serviceType)) {
    throw badRequest('All services must match the selected service type.')
  }
  // ...and offered at this branch (R4.3); the database refuses the same.
  assertServicesOfferedAt(services, branch)

  // Pricing + duration (GST-inclusive paise, integer math only).
  const { totalAmountPaise, totalDurationMinutes } = calculateBookingTotal(
    services.map((s) => ({
      pricePaise: s.pricePaise,
      durationMinutes: s.durationMinutes,
    })),
  )
  const endTime = addMinutesToTime(startTime, totalDurationMinutes)

  // The branch's settings decide the slot: its opening hours that weekday,
  // the 30-minute grid, its lead time and booking window (409 saying why).
  assertSlotBookable(policy, {
    date: bookingDate,
    startTime,
    durationMinutes: totalDurationMinutes,
    now,
    actor: 'customer',
    branchName: branch.name,
  })
  // ...and how many upcoming bookings a customer may hold there (409).
  assertBookingCap({
    rules: policy.bookingRules,
    upcomingAtBranch: unwrap(upcomingRead),
    branchName: branch.name,
  })

  // Preserve the requested service order for snapshots + staff assignment.
  // A pending booking carries a tentative assignee that the admin replaces on
  // approval: preferably someone not on approved leave that day, else anyone
  // who works at the branch.
  const orderedServices = uniqueServiceIds.map((id) => {
    const svc = services.find((s) => s.id === id)
    if (!svc) throw badRequest(`Service ${id} not found.`)
    return svc
  })
  const serviceRows = await Promise.all(
    orderedServices.map(async (svc, index) => {
      const staffId =
        (await getDefaultStaffForService(svc.id, branch.id, bookingDate)) ??
        (await getDefaultStaffForService(svc.id, branch.id))
      if (!staffId) {
        throw badRequest('No staff available to perform the selected services.')
      }
      return {
        serviceId: svc.id,
        staffId,
        serviceNameSnapshot: svc.name,
        priceAtBookingPaise: svc.pricePaise,
        durationMinutes: svc.durationMinutes,
        displayOrder: index,
      }
    }),
  )

  const bookingNumber = generateBookingNumber(
    branch.code,
    serviceType,
    new Date(`${bookingDate}T00:00:00.000Z`),
  )

  // A customer's own booking always enters the approval queue. Only staff
  // create walk-ins (confirmed immediately, Req 5.9), through the admin
  // portal's POST /api/bookings/new — never through this customer endpoint.
  const created = await createBookingWithServices(
    {
      bookingNumber,
      branchId,
      customerId,
      status: 'pending',
      serviceType,
      bookingDate: new Date(`${bookingDate}T00:00:00.000Z`),
      startTime,
      endTime,
      totalAmountPaise,
      totalDurationMinutes,
      isWalkin: false,
      notes: notes ?? null,
      // The settings revision that accepted it: later edits never rewrite it.
      settingsRevision: policy.revision,
    },
    serviceRows,
    {
      admission: {
        branchName: branch.name,
        todayISO: istToday(now),
        maxUpcoming: policy.bookingRules.maxActiveBookingsPerCustomer,
      },
      ...(request ? { request } : {}),
    },
  )

  // Best-effort follow-ups, sent together (#339): each is an HTTPS call to
  // QStash or Ably, and none waits for another. enqueueJob and
  // publishBookingEvent never throw and no-op without their credentials, so
  // they can never break booking creation or change its response.
  // 1. Stale-pending alert at +2h.
  // 2. No-show check 15 minutes after the appointment's end. The end instant is
  //    the IST wall-clock (the salon's timezone) of bookingDate + endTime; only
  //    enqueue when that instant is still in the future.
  // 3. Realtime: announce the new booking on the booking's own channel and the
  //    per-branch admin feed.
  const noShowDelaySeconds = noShowCheckDelaySeconds(bookingDate, startTime, endTime)
  await Promise.all([
    enqueueJob('/api/jobs/stale-booking-alert', { bookingId: created.id }, 2 * 60 * 60),
    noShowDelaySeconds > 0
      ? enqueueJob('/api/jobs/noshow-check', { bookingId: created.id }, noShowDelaySeconds)
      : undefined,
    publishBookingEvent({
      bookingId: created.id,
      branchId,
      customerId,
      event: 'created',
      data: { status: created.status },
    }),
  ])

  return apiSuccess(
    {
      id: created.id,
      bookingNumber: created.bookingNumber,
      status: created.status,
    },
    undefined,
    201,
  )
}

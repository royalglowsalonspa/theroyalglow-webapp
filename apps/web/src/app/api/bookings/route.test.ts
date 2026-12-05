// @vitest-environment node
/************************************************************
 * Author       : KATABATHUNI BOSE
 * Project      : theroyalglow-webapp (apps/web)
 * Module Name  : bookings/route.test
 * Scope        : Unit + property tests for GET|POST /api/bookings (customer)
 *
 * Description  : Vitest unit tests and `fast-check` property-based tests for the
 *                customer booking COLLECTION route (apps/web/src/app/api/bookings/
 *                route.ts). Covers:
 *                  - 1.9   Unauthenticated gate (GET + POST → UNAUTHENTICATED 401)
 *                  - 13.5  Property 11 — each selected service is snapshotted
 *                  - 13.6  Property 12 — mixed service types are rejected (400)
 *                  - 13.7  Property 13 — customer bookings are never walk-ins
 *                  - 13.9  Edge guards: empty serviceIds → 400, forced
 *                          unavailable slot → BOOKING_SLOT_UNAVAILABLE 409
 *                  - R6.3  The branch's hours, window, lead time and booking
 *                          limit decide; the booking records the revision
 *
 * Approach     : `@/lib/api/session` (requireSession) and `@rgss/db/queries`
 *                (getServicesByIds, getBranchById, getDefaultStaffForService,
 *                createBookingWithServices, getBookingsByCustomer) are mocked
 *                with in-memory fakes — NO real DB or network. `@/lib/jobs/enqueue`
 *                is mocked to a no-op so best-effort job enqueues never run.
 *                `@rgss/business` stays REAL (pure functions). The route's
 *                exported handler is invoked directly with a constructed Request
 *                and the JSON envelope + status are asserted.
 *
 * Layer        : Testing
 *
 * Notes        : Runs in the `node` environment (server route handlers).
 *                Property tests run a minimum of 100 iterations.
 *                Validates: Requirements 5.1, 5.3, 5.4, 5.7, 5.8, 5.9, 6.1
 ************************************************************/

import { AppError, conflict, ERROR_CODES } from '@rgss/errors'
import { DEFAULT_BOOKING_RULES, DEFAULT_BUSINESS_HOURS } from '@rgss/types'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ---------------------------------------------------------------------------
// Mock seams. The session guard, the data-access layer, and the best-effort job
// enqueue are mocked so the handlers run without a real session, a live Neon
// connection, or a QStash publish. `@rgss/business` is intentionally NOT
// mocked — its functions (pricing, slot rules, booking-number) are pure.
// ---------------------------------------------------------------------------
const sessionMocks = vi.hoisted(() => {
  const requireSession = vi.fn()
  return {
    requireSession,
    // POST now gates on requireOnboardedCustomer (session AND a completed
    // customer_profile). Delegating to requireSession keeps every existing
    // default and rejection in this file applicable; the onboarding-specific
    // 403 is asserted by overriding this mock directly.
    requireOnboardedCustomer: vi.fn(() => requireSession()),
    getOptionalSession: vi.fn(),
  }
})

const dbMocks = vi.hoisted(() => ({
  getServicesByIds: vi.fn(),
  getBranchById: vi.fn(),
  getBranchPolicy: vi.fn(),
  countUpcomingBookingsAtBranch: vi.fn(async () => 0),
  getClosureOn: vi.fn(async (): Promise<{ name: string; allBranches: boolean } | null> => null),
  getDefaultStaffForService: vi.fn(),
  createBookingWithServices: vi.fn(),
  findCustomerBookingRequest: vi.fn(),
  getBookingsByCustomer: vi.fn(),
}))

const enqueueMock = vi.hoisted(() => vi.fn())

vi.mock('@/lib/api/session', () => sessionMocks)
vi.mock('@rgss/db/queries', () => dbMocks)
vi.mock('@/lib/jobs/enqueue', () => ({ enqueueJob: enqueueMock }))

// Route handlers under test (imported after the mocks are registered).
import { GET, POST } from './route'

// ---------------------------------------------------------------------------
// Shared types + helpers
// ---------------------------------------------------------------------------
type ServiceType = 'salon' | 'spa'

type FakeService = {
  id: string
  name: string
  pricePaise: number
  durationMinutes: number
  serviceType: ServiceType
  isActive: boolean
}

const CUSTOMER_SESSION = { user: { id: 'cust_1', role: 'customer' } }

// Monday 01/06/2026, 10:00 IST: the bookings below (10/06) are 9 days ahead.
const NOW = new Date('2026-06-01T04:30:00.000Z')

// The branch's current settings (R6.3): the documented defaults at revision 4.
const POLICY = {
  branchId: 'br_1',
  branchName: 'Rayasandra',
  revision: 4,
  businessHours: DEFAULT_BUSINESS_HOURS,
  bookingRules: DEFAULT_BOOKING_RULES,
}

// In-memory catalogue + branch backing the query-layer fakes.
let fakeServices: Map<string, FakeService>
let fakeBranch: { id: string; code: string; status: string; name: string } | null

function setServices(services: FakeService[]): void {
  fakeServices = new Map(services.map((s) => [s.id, s]))
}

function postRequest(body: unknown): Request {
  return new Request('https://theroyalglow.in/api/bookings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function getRequest(query = ''): Request {
  return new Request(`https://theroyalglow.in/api/bookings${query}`)
}

// The collection route has no dynamic params, but its handlers are typed
// `(req, ctx) => Promise<Response>` via withErrorHandler. Pass an empty params
// context to satisfy the signature without affecting behaviour.
const ROUTE_CTX = { params: Promise.resolve({}) } as never

const unauthenticated = () =>
  new AppError({
    code: ERROR_CODES.UNAUTHENTICATED,
    message: 'You must be signed in.',
    statusCode: 401,
  })

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })

  // Default: an authenticated customer.
  sessionMocks.requireSession.mockResolvedValue(CUSTOMER_SESSION)

  // Default operational branch, with its settings and no upcoming bookings.
  fakeBranch = { id: 'br_1', code: 'RS', status: 'operational', name: 'Rayasandra' }
  fakeServices = new Map()
  dbMocks.getBranchPolicy.mockResolvedValue(POLICY)
  dbMocks.countUpcomingBookingsAtBranch.mockResolvedValue(0)
  dbMocks.findCustomerBookingRequest.mockResolvedValue(null)

  // Query-layer fakes wired to the in-memory store.
  dbMocks.getBranchById.mockImplementation(async (id: string) =>
    fakeBranch && fakeBranch.id === id ? fakeBranch : null,
  )
  dbMocks.getServicesByIds.mockImplementation(async (ids: string[]) =>
    ids.map((id) => fakeServices.get(id)).filter((s): s is FakeService => Boolean(s)),
  )
  dbMocks.getDefaultStaffForService.mockResolvedValue('staff_1')
  // Echo the booking's generated number + status back so callers can assert them.
  dbMocks.createBookingWithServices.mockImplementation(
    async (booking: { bookingNumber: string; status: string }) => ({
      id: 'bk_generated_1',
      bookingNumber: booking.bookingNumber,
      status: booking.status,
    }),
  )
  dbMocks.getBookingsByCustomer.mockResolvedValue([])

  // enqueueJob is best-effort and mocked to a no-op.
  enqueueMock.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.useRealTimers()
})

// ---------------------------------------------------------------------------
// fast-check arbitraries
// ---------------------------------------------------------------------------

// A single service. ids are assigned by the caller to guarantee uniqueness.
const serviceArb = (type?: ServiceType) =>
  fc.record({
    name: fc.string({ minLength: 1, maxLength: 24 }),
    pricePaise: fc.integer({ min: 1, max: 1_000_000 }),
    // Bounded so the total duration of up to 5 services starting at 10:00
    // always finishes before the 21:00 close (5 * 120 = 600 min ≤ 660).
    durationMinutes: fc.integer({ min: 15, max: 120 }),
    serviceType: type ? fc.constant(type) : fc.constantFrom<ServiceType>('salon', 'spa'),
  })

// A set of 1–5 services all sharing one (randomly chosen) service type, with
// unique ids assigned by index.
const uniformServicesArb = fc
  .tuple(
    fc.constantFrom<ServiceType>('salon', 'spa'),
    fc.array(serviceArb(), { minLength: 1, maxLength: 5 }),
  )
  .map(([type, specs]) =>
    specs.map(
      (s, i): FakeService => ({
        ...s,
        id: `svc_${i}`,
        serviceType: type,
        isActive: true,
      }),
    ),
  )

// A set of 1–5 services with independently-random types (may be mixed), unique
// ids assigned by index.
const possiblyMixedServicesArb = fc
  .array(serviceArb(), { minLength: 1, maxLength: 5 })
  .map((specs) =>
    specs.map(
      (s, i): FakeService => ({
        ...s,
        id: `svc_${i}`,
        isActive: true,
      }),
    ),
  )

// ===========================================================================
// 1.9 Unauthenticated gate — GET + POST → UNAUTHENTICATED 401
//     Validates: Requirements 5.1, 6.1
// ===========================================================================
describe('Unauthenticated gate (Task 1.9)', () => {
  it('GET /api/bookings → 401 UNAUTHENTICATED with no session', async () => {
    sessionMocks.requireSession.mockRejectedValue(unauthenticated())

    const res = await GET(getRequest(), ROUTE_CTX)
    const body = await res.json()

    expect(res.status).toBe(401)
    expect(body.success).toBe(false)
    expect(body.error).toMatchObject({
      code: ERROR_CODES.UNAUTHENTICATED,
      statusCode: 401,
      requestId: expect.any(String),
    })
    // The guard short-circuits before any data access.
    expect(dbMocks.getBookingsByCustomer).not.toHaveBeenCalled()
  })

  it('POST /api/bookings → 401 UNAUTHENTICATED with no session', async () => {
    sessionMocks.requireSession.mockRejectedValue(unauthenticated())

    const res = await POST(
      postRequest({
        branchId: 'br_1',
        serviceType: 'salon',
        bookingDate: '2026-06-10',
        startTime: '10:00',
        serviceIds: ['svc_0'],
      }),
      ROUTE_CTX,
    )
    const body = await res.json()

    expect(res.status).toBe(401)
    expect(body.success).toBe(false)
    expect(body.error).toMatchObject({
      code: ERROR_CODES.UNAUTHENTICATED,
      statusCode: 401,
      requestId: expect.any(String),
    })
    // No booking is created when unauthenticated.
    expect(dbMocks.createBookingWithServices).not.toHaveBeenCalled()
  })
})

/************************************************************
 * ONBOARDING GATE
 *
 * A booking's `customer_id` FKs `user.id`, NOT `customer_profile.id`, so the
 * database will happily accept an appointment for a user who never onboarded —
 * leaving the salon with a booking it has no phone number for, and an invoice
 * whose customerPhone is null (getInvoiceForPdf LEFT JOINs the profile).
 *
 * requireOnboardedCustomer is the only thing preventing that, so these tests
 * pin it. Before this gate existed, a signed-in user with no profile could book.
 ************************************************************/
describe('Onboarding gate — no booking without a completed profile', () => {
  const VALID_BODY = {
    branchId: 'br_1',
    serviceType: 'salon' as const,
    bookingDate: '2026-06-10',
    startTime: '10:00',
    serviceIds: ['svc_0'],
  }

  it('POST → 403 ONBOARDING_REQUIRED when the customer has no customer_profile', async () => {
    // `Once`, not `mockRejectedValue`: vi.clearAllMocks() in beforeEach clears
    // calls but NOT implementations, so a persistent rejection would leak into
    // every later test in this file.
    sessionMocks.requireOnboardedCustomer.mockRejectedValueOnce(
      new AppError({
        code: ERROR_CODES.ONBOARDING_REQUIRED,
        message: 'Please complete your profile before booking.',
        statusCode: 403,
      }),
    )

    const res = await POST(postRequest(VALID_BODY), ROUTE_CTX)
    const body = await res.json()

    expect(res.status).toBe(403)
    expect(body.success).toBe(false)
    expect(body.error).toMatchObject({
      code: ERROR_CODES.ONBOARDING_REQUIRED,
      statusCode: 403,
      requestId: expect.any(String),
    })
  })

  it('writes nothing at all when the profile is missing', async () => {
    sessionMocks.requireOnboardedCustomer.mockRejectedValueOnce(
      new AppError({
        code: ERROR_CODES.ONBOARDING_REQUIRED,
        message: 'Please complete your profile before booking.',
        statusCode: 403,
      }),
    )

    await POST(postRequest(VALID_BODY), ROUTE_CTX)

    // The gate short-circuits before validation, pricing and the insert.
    expect(dbMocks.createBookingWithServices).not.toHaveBeenCalled()
    expect(dbMocks.getServicesByIds).not.toHaveBeenCalled()
    expect(dbMocks.getBranchById).not.toHaveBeenCalled()
  })

  it('POST goes through the onboarding gate, not the plain session check', async () => {
    // Guards against a future refactor quietly swapping the gate back to
    // requireSession, which would silently reopen the hole.
    await POST(postRequest(VALID_BODY), ROUTE_CTX)

    expect(sessionMocks.requireOnboardedCustomer).toHaveBeenCalled()
  })

  it('GET stays on the plain session check — reading your own bookings needs no profile', async () => {
    await GET(getRequest(), ROUTE_CTX)

    expect(sessionMocks.requireSession).toHaveBeenCalled()
  })
})

// ===========================================================================
// 13.5 — Property 11: Each selected service is snapshotted
//        Validates: Requirements 5.7
// ===========================================================================
describe('Property 11: each selected service is snapshotted (Task 13.5)', () => {
  // Feature: backend-api, Property 11: Each selected service is snapshotted
  it('POST writes one snapshot per service with matching name + price-paise', async () => {
    await fc.assert(
      fc.asyncProperty(uniformServicesArb, async (services) => {
        vi.clearAllMocks()
        sessionMocks.requireSession.mockResolvedValue(CUSTOMER_SESSION)
        setServices(services)
        dbMocks.getBranchById.mockResolvedValue(fakeBranch)
        dbMocks.getServicesByIds.mockImplementation(async (ids: string[]) =>
          ids.map((id) => fakeServices.get(id)).filter((s): s is FakeService => Boolean(s)),
        )
        dbMocks.getDefaultStaffForService.mockResolvedValue('staff_1')
        dbMocks.createBookingWithServices.mockImplementation(
          async (booking: { bookingNumber: string; status: string }) => ({
            id: 'bk_generated_1',
            bookingNumber: booking.bookingNumber,
            status: booking.status,
          }),
        )
        enqueueMock.mockResolvedValue(undefined)

        const res = await POST(
          postRequest({
            branchId: 'br_1',
            serviceType: services[0]?.serviceType,
            bookingDate: '2026-06-10',
            startTime: '10:00',
            serviceIds: services.map((s) => s.id),
          }),
          ROUTE_CTX,
        )

        expect(res.status).toBe(201)
        expect(dbMocks.createBookingWithServices).toHaveBeenCalledOnce()

        // Second positional arg is the snapshotted booking_service rows.
        const serviceRows = dbMocks.createBookingWithServices.mock.calls[0]?.[1] as Array<{
          serviceId: string
          serviceNameSnapshot: string
          priceAtBookingPaise: number
        }>

        // Exactly one snapshot row per selected service.
        expect(serviceRows).toHaveLength(services.length)

        // Each snapshot's name + price-paise match the source service.
        for (const row of serviceRows) {
          const source = fakeServices.get(row.serviceId)
          expect(source).toBeDefined()
          expect(row.serviceNameSnapshot).toBe(source?.name)
          expect(row.priceAtBookingPaise).toBe(source?.pricePaise)
        }
      }),
      { numRuns: 100 },
    )
  })
})

// ===========================================================================
// 13.6 — Property 12: Mixed service types are rejected
//        Validates: Requirements 5.4
// ===========================================================================
describe('Property 12: mixed service types are rejected (Task 13.6)', () => {
  // Feature: backend-api, Property 12: Mixed service types are rejected
  it('POST → VALIDATION_ERROR 400 iff selected services span >1 service type', async () => {
    await fc.assert(
      fc.asyncProperty(possiblyMixedServicesArb, async (services) => {
        vi.clearAllMocks()
        sessionMocks.requireSession.mockResolvedValue(CUSTOMER_SESSION)
        setServices(services)
        dbMocks.getBranchById.mockResolvedValue(fakeBranch)
        dbMocks.getServicesByIds.mockImplementation(async (ids: string[]) =>
          ids.map((id) => fakeServices.get(id)).filter((s): s is FakeService => Boolean(s)),
        )
        dbMocks.getDefaultStaffForService.mockResolvedValue('staff_1')
        dbMocks.createBookingWithServices.mockImplementation(
          async (booking: { bookingNumber: string; status: string }) => ({
            id: 'bk_generated_1',
            bookingNumber: booking.bookingNumber,
            status: booking.status,
          }),
        )
        enqueueMock.mockResolvedValue(undefined)

        const distinctTypes = new Set(services.map((s) => s.serviceType))
        const isMixed = distinctTypes.size > 1

        // Request the type of the first service so a uniform set always matches
        // (isolating the mixed-type rejection as the only failure source).
        const res = await POST(
          postRequest({
            branchId: 'br_1',
            serviceType: services[0]?.serviceType,
            bookingDate: '2026-06-10',
            startTime: '10:00',
            serviceIds: services.map((s) => s.id),
          }),
          ROUTE_CTX,
        )
        const body = await res.json()

        if (isMixed) {
          expect(res.status).toBe(400)
          expect(body.success).toBe(false)
          expect(body.error).toMatchObject({
            code: ERROR_CODES.VALIDATION_ERROR,
            statusCode: 400,
          })
          expect(dbMocks.createBookingWithServices).not.toHaveBeenCalled()
        } else {
          expect(res.status).toBe(201)
          expect(body.success).toBe(true)
        }
      }),
      { numRuns: 100 },
    )
  })
})

// ===========================================================================
// 13.7 — Property 13: a customer can never create a walk-in
//        Validates: Requirements 5.9 (walk-ins are staff-created only, through
//        the admin portal's POST /api/bookings/new)
// ===========================================================================
describe('Property 13: customer bookings are never walk-ins (Task 13.7)', () => {
  // Feature: backend-api, Property 13: only staff create confirmed walk-ins.
  // Before this rule the endpoint trusted a client `isWalkin: true`, which let a
  // customer confirm their own booking and skip the approval queue.
  it('status is pending and isWalkin false, whatever walk-in flag the client sends', async () => {
    await fc.assert(
      fc.asyncProperty(uniformServicesArb, fc.boolean(), async (services, isWalkin) => {
        vi.clearAllMocks()
        sessionMocks.requireSession.mockResolvedValue(CUSTOMER_SESSION)
        setServices(services)
        dbMocks.getBranchById.mockResolvedValue(fakeBranch)
        dbMocks.getServicesByIds.mockImplementation(async (ids: string[]) =>
          ids.map((id) => fakeServices.get(id)).filter((s): s is FakeService => Boolean(s)),
        )
        dbMocks.getDefaultStaffForService.mockResolvedValue('staff_1')
        dbMocks.createBookingWithServices.mockImplementation(
          async (booking: { bookingNumber: string; status: string }) => ({
            id: 'bk_generated_1',
            bookingNumber: booking.bookingNumber,
            status: booking.status,
          }),
        )
        enqueueMock.mockResolvedValue(undefined)

        const res = await POST(
          postRequest({
            branchId: 'br_1',
            serviceType: services[0]?.serviceType,
            bookingDate: '2026-06-10',
            startTime: '10:00',
            serviceIds: services.map((s) => s.id),
            isWalkin,
          }),
          ROUTE_CTX,
        )
        const body = await res.json()

        expect(res.status).toBe(201)
        expect(body.data.status).toBe('pending')

        // What reaches the query layer follows the same rule.
        const persisted = dbMocks.createBookingWithServices.mock.calls[0]?.[0] as {
          status: string
          isWalkin: boolean
        }
        expect(persisted.status).toBe('pending')
        expect(persisted.isWalkin).toBe(false)
      }),
      { numRuns: 100 },
    )
  })
})

// ===========================================================================
// 13.9 — Edge guards on booking creation
//        Validates: Requirements 5.3, 5.8
// ===========================================================================
describe('Customer booking request replay', () => {
  const key = '7af1bdda-1ad4-4472-8017-06ec14c536bc'
  const input = {
    branchId: 'br_1',
    serviceType: 'salon',
    bookingDate: '2026-06-10',
    startTime: '11:00',
    serviceIds: ['svc_cut'],
    idempotencyKey: key,
  }

  beforeEach(() => {
    setServices([
      {
        id: 'svc_cut',
        name: 'Cut',
        pricePaise: 50_000,
        durationMinutes: 30,
        serviceType: 'salon',
        isActive: true,
      },
    ])
  })

  it('returns the original booking before mutable gates and rejects changed details under the same key', async () => {
    const first = await POST(postRequest(input), ROUTE_CTX)
    expect(first.status).toBe(201)
    const { data } = await first.json()
    const write = dbMocks.createBookingWithServices.mock.calls[0]?.[2]
    expect(write).toMatchObject({
      admission: { branchName: 'Rayasandra', todayISO: '2026-06-01' },
      request: { key, fingerprint: expect.any(String) },
    })
    dbMocks.findCustomerBookingRequest.mockResolvedValue({
      ...data,
      fingerprint: write.request.fingerprint,
    })
    fakeBranch = null
    const duplicate = await POST(postRequest(input), ROUTE_CTX)
    expect(duplicate.status).toBe(200)
    expect((await duplicate.json()).data).toEqual(data)
    expect(dbMocks.findCustomerBookingRequest).toHaveBeenLastCalledWith('cust_1', key)
    expect(dbMocks.createBookingWithServices).toHaveBeenCalledOnce()
    expect(enqueueMock).toHaveBeenCalledTimes(2)

    const conflict = await POST(postRequest({ ...input, startTime: '12:00' }), ROUTE_CTX)
    expect(conflict.status).toBe(409)
    expect(dbMocks.createBookingWithServices).toHaveBeenCalledOnce()
  })

  it('recovers the committed result when a concurrent duplicate fills the final place', async () => {
    dbMocks.createBookingWithServices.mockImplementationOnce(async (_booking, _services, write) => {
      dbMocks.findCustomerBookingRequest.mockResolvedValue({
        id: 'bk_existing',
        bookingNumber: 'BK-RS-existing',
        fingerprint: write.request.fingerprint,
      })
      throw new AppError({
        code: ERROR_CODES.BOOKING_LIMIT_REACHED,
        message: 'Full',
        statusCode: 409,
      })
    })
    const replay = await POST(postRequest(input), ROUTE_CTX)
    expect(replay.status).toBe(200)
    expect((await replay.json()).data).toEqual({
      id: 'bk_existing',
      bookingNumber: 'BK-RS-existing',
      status: 'pending',
    })
    expect(enqueueMock).not.toHaveBeenCalled()
  })
})

describe('Booking-create edge guards (Task 13.9)', () => {
  it('empty serviceIds → VALIDATION_ERROR 400 (Req 5.3)', async () => {
    setServices([
      {
        id: 'svc_0',
        name: 'Cut',
        pricePaise: 50000,
        durationMinutes: 30,
        serviceType: 'salon',
        isActive: true,
      },
    ])

    const res = await POST(
      postRequest({
        branchId: 'br_1',
        serviceType: 'salon',
        bookingDate: '2026-06-10',
        startTime: '10:00',
        serviceIds: [],
      }),
      ROUTE_CTX,
    )
    const body = await res.json()

    expect(res.status).toBe(400)
    expect(body.success).toBe(false)
    expect(body.error).toMatchObject({
      code: ERROR_CODES.VALIDATION_ERROR,
      statusCode: 400,
    })
    expect(dbMocks.createBookingWithServices).not.toHaveBeenCalled()
  })

  it('forced unavailable slot → BOOKING_SLOT_UNAVAILABLE 409 (Req 5.8)', async () => {
    setServices([
      {
        id: 'svc_0',
        name: 'Cut',
        pricePaise: 50000,
        durationMinutes: 30,
        serviceType: 'salon',
        isActive: true,
      },
    ])

    // 09:00 is before the 10:00 open → not a bookable slot start.
    const res = await POST(
      postRequest({
        branchId: 'br_1',
        serviceType: 'salon',
        bookingDate: '2026-06-10',
        startTime: '09:00',
        serviceIds: ['svc_0'],
      }),
      ROUTE_CTX,
    )
    const body = await res.json()

    expect(res.status).toBe(409)
    expect(body.success).toBe(false)
    expect(body.error).toMatchObject({
      code: ERROR_CODES.BOOKING_SLOT_UNAVAILABLE,
      statusCode: 409,
    })
    expect(dbMocks.createBookingWithServices).not.toHaveBeenCalled()
  })
})

// ===========================================================================
// Multi-branch R1.8 — a closed day takes no booking
// ===========================================================================
describe('Closed days (R1.8)', () => {
  it('refuses a booking on a day the branch is closed, naming it, and writes nothing', async () => {
    dbMocks.getBranchById.mockResolvedValueOnce({
      id: 'br_1',
      code: 'RS',
      status: 'operational',
      name: 'Rayasandra',
    })
    dbMocks.getClosureOn.mockResolvedValueOnce({ name: 'Diwali', allBranches: true })

    const res = await POST(
      postRequest({
        branchId: 'br_1',
        serviceType: 'salon',
        bookingDate: '2099-11-08',
        startTime: '10:00',
        serviceIds: ['svc_1'],
      }),
      ROUTE_CTX,
    )
    const body = await res.json()

    expect(res.status).toBe(409)
    expect(body.error).toMatchObject({
      code: ERROR_CODES.BOOKING_SLOT_UNAVAILABLE,
      message: 'Rayasandra is closed on 08/11/2099 (Diwali).',
    })
    expect(dbMocks.getClosureOn).toHaveBeenCalledWith('br_1', '2099-11-08')
    // The services were read in the same round trip, but nothing after the
    // closure check ran.
    expect(dbMocks.getDefaultStaffForService).not.toHaveBeenCalled()
    expect(dbMocks.createBookingWithServices).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })
})

// ===========================================================================
// #339 — the checks' reads share one round trip, and refuse in the same order
// ===========================================================================
describe('Round trips (#339)', () => {
  const body = {
    branchId: 'br_1',
    serviceType: 'salon',
    bookingDate: '2026-06-10',
    startTime: '11:00',
    serviceIds: ['svc_1'],
  }

  beforeEach(() => {
    setServices([
      {
        id: 'svc_1',
        name: 'Cut',
        pricePaise: 50000,
        durationMinutes: 30,
        serviceType: 'salon',
        isActive: true,
      },
    ])
  })

  it('starts every read the checks need before any of them answers', async () => {
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    dbMocks.getBranchById.mockImplementationOnce(async () => {
      await gate
      return fakeBranch
    })

    const pending = POST(postRequest(body), ROUTE_CTX)
    await vi.waitFor(() => {
      expect(dbMocks.getClosureOn).toHaveBeenCalledWith('br_1', '2026-06-10')
      expect(dbMocks.getBranchPolicy).toHaveBeenCalledWith('br_1')
      expect(dbMocks.getServicesByIds).toHaveBeenCalledWith(['svc_1'])
      expect(dbMocks.countUpcomingBookingsAtBranch).toHaveBeenCalledWith(
        'cust_1',
        'br_1',
        '2026-06-01',
      )
    })
    release()

    expect((await pending).status).toBe(201)
  })

  it('still refuses an unknown branch first, whatever the later reads found', async () => {
    fakeBranch = null
    dbMocks.getBranchPolicy.mockRejectedValue(
      conflict(ERROR_CODES.BRANCH_SETTINGS_INCOMPLETE, 'No valid booking settings.'),
    )

    const res = await POST(postRequest(body), ROUTE_CTX)

    expect(res.status).toBe(400)
    expect((await res.json()).error.message).toBe('Branch not found.')
  })

  it('still refuses a branch that is not taking bookings before reading its settings', async () => {
    fakeBranch = { id: 'br_1', code: 'MH', status: 'opens_soon', name: 'Marathahalli' }
    dbMocks.getBranchPolicy.mockRejectedValue(
      conflict(ERROR_CODES.BRANCH_SETTINGS_INCOMPLETE, 'No valid booking settings.'),
    )

    const res = await POST(postRequest(body), ROUTE_CTX)

    expect(res.status).toBe(400)
    expect((await res.json()).error.message).toBe('Selected branch is not accepting bookings.')
  })

  it('sends the follow-up jobs together, after the write', async () => {
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    enqueueMock.mockImplementationOnce(async () => {
      await gate
    })

    const pending = POST(postRequest(body), ROUTE_CTX)
    await vi.waitFor(() => {
      expect(enqueueMock).toHaveBeenCalledTimes(2)
    })
    expect(dbMocks.createBookingWithServices).toHaveBeenCalledTimes(1)
    expect(enqueueMock.mock.calls.map(([path]) => path)).toEqual([
      '/api/jobs/stale-booking-alert',
      '/api/jobs/noshow-check',
    ])
    release()

    expect((await pending).status).toBe(201)
  })
})

// ===========================================================================
// Multi-branch R6.3 — the branch's own settings decide the booking
// ===========================================================================
describe("The branch's booking settings (R6.3)", () => {
  const CUT = {
    id: 'svc_0',
    name: 'Cut',
    pricePaise: 50000,
    durationMinutes: 60,
    serviceType: 'salon' as const,
    isActive: true,
  }

  function book(overrides: Record<string, unknown> = {}) {
    return POST(
      postRequest({
        branchId: 'br_1',
        serviceType: 'salon',
        bookingDate: '2026-06-10',
        startTime: '11:00',
        serviceIds: ['svc_0'],
        ...overrides,
      }),
      ROUTE_CTX,
    )
  }

  beforeEach(() => {
    setServices([CUT])
  })

  it('records the settings revision that accepted the booking', async () => {
    const res = await book()

    expect(res.status).toBe(201)
    expect(dbMocks.getBranchPolicy).toHaveBeenCalledWith('br_1')
    expect(dbMocks.createBookingWithServices.mock.calls[0]?.[0]).toMatchObject({
      settingsRevision: 4,
    })
  })

  it("refuses a time outside that weekday's hours at the branch, saying them", async () => {
    // Wednesdays 12:00–20:00 at this branch.
    dbMocks.getBranchPolicy.mockResolvedValue({
      ...POLICY,
      businessHours: {
        ...DEFAULT_BUSINESS_HOURS,
        wed: { open: '12:00', close: '20:00', closed: false },
      },
    })

    const body = await (await book()).json()

    expect(body.error).toMatchObject({
      code: ERROR_CODES.BOOKING_SLOT_UNAVAILABLE,
      message:
        'Rayasandra is open 12:00–20:00 on Wednesdays, and the booking must finish by 20:00.',
    })
    expect(dbMocks.createBookingWithServices).not.toHaveBeenCalled()
  })

  it('refuses a date beyond the booking window and a time inside the lead time', async () => {
    const late = await (await book({ bookingDate: '2026-07-15' })).json()
    expect(late.error).toMatchObject({
      code: ERROR_CODES.BOOKING_SLOT_UNAVAILABLE,
      message: 'Rayasandra takes bookings up to 30 days ahead.',
    })

    // 10:30 today is half an hour away; the branch asks for an hour.
    const soon = await (await book({ bookingDate: '2026-06-01', startTime: '10:30' })).json()
    expect(soon.error.message).toBe('Book at least 1 hour ahead.')
    expect(dbMocks.createBookingWithServices).not.toHaveBeenCalled()
  })

  it('refuses a customer at the branch’s limit of upcoming bookings, counted there', async () => {
    dbMocks.countUpcomingBookingsAtBranch.mockResolvedValue(3)

    const res = await book()
    const body = await res.json()

    expect(res.status).toBe(409)
    expect(body.error.code).toBe(ERROR_CODES.BOOKING_LIMIT_REACHED)
    expect(dbMocks.countUpcomingBookingsAtBranch).toHaveBeenCalledWith(
      'cust_1',
      'br_1',
      '2026-06-01',
    )
    expect(dbMocks.createBookingWithServices).not.toHaveBeenCalled()
  })

  it('follows a lower limit at this branch', async () => {
    dbMocks.getBranchPolicy.mockResolvedValue({
      ...POLICY,
      bookingRules: { ...DEFAULT_BOOKING_RULES, maxActiveBookingsPerCustomer: 1 },
    })
    dbMocks.countUpcomingBookingsAtBranch.mockResolvedValue(1)

    const body = await (await book()).json()

    expect(body.error.message).toMatch(/1 upcoming booking at Rayasandra/)
  })

  it('answers 409 when the branch has no readable settings, never defaults', async () => {
    dbMocks.getBranchPolicy.mockRejectedValue(
      conflict(ERROR_CODES.BRANCH_SETTINGS_INCOMPLETE, 'Rayasandra has no valid booking settings.'),
    )

    const res = await book()

    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe(ERROR_CODES.BRANCH_SETTINGS_INCOMPLETE)
    expect(dbMocks.createBookingWithServices).not.toHaveBeenCalled()
  })
})

// ===========================================================================
// Multi-branch R4.3 — only services the branch offers can be booked there
// ===========================================================================
describe('Branch availability (R4.3)', () => {
  function book(serviceIds: string[]) {
    return POST(
      postRequest({
        branchId: 'br_1',
        serviceType: 'salon',
        bookingDate: '2026-06-10',
        startTime: '11:00',
        serviceIds,
      }),
      ROUTE_CTX,
    )
  }

  const base = {
    pricePaise: 50000,
    durationMinutes: 30,
    serviceType: 'salon' as const,
    isActive: true,
  }

  it('refuses a service the branch doesn’t offer, naming it, and writes nothing', async () => {
    setServices([
      { ...base, id: 'svc_cut', name: 'Cut' },
      { ...base, id: 'svc_colour', name: 'Colour', availableBranchIds: ['br_2'] } as FakeService,
    ])

    const res = await book(['svc_cut', 'svc_colour'])
    const body = await res.json()

    expect(res.status).toBe(400)
    expect(body.error).toMatchObject({
      code: 'VALIDATION_ERROR',
      message:
        "Colour isn't offered at Rayasandra. Choose another service, or book at a branch that offers it.",
    })
    expect(dbMocks.createBookingWithServices).not.toHaveBeenCalled()
  })

  it('books services offered at every branch or listed for this one', async () => {
    setServices([
      { ...base, id: 'svc_cut', name: 'Cut', availableBranchIds: null } as FakeService,
      { ...base, id: 'svc_colour', name: 'Colour', availableBranchIds: ['br_1'] } as FakeService,
    ])

    const res = await book(['svc_cut', 'svc_colour'])

    expect(res.status).toBe(201)
    expect(dbMocks.createBookingWithServices).toHaveBeenCalledTimes(1)
  })
})

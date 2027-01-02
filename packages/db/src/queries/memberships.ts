/************************************************************
 * Author       : KATABATHUNI BOSE
 * Date         : Created - 04-06-2026 & Updated - 04-06-2026
 *
 * Project      : theroyalglow-webapp
 * Module Name  : memberships
 * Scope        : Data Access — Memberships
 *
 * Description  : Query functions for SPA membership management including
 *                creation, session recording, and administrative operations.
 *
 * Responsibilities :
 * - Fetch membership tiers, individual memberships, and member sessions
 * - Create membership with purchase invoice atomically
 * - Record membership sessions (booking + invoice + guarded hour deduction)
 * - Resolve a retried session request to the session it already recorded
 * - Enforce one active membership per customer
 * - Cancel memberships with reason tracking
 *
 * Features / Functionality :
 * - Atomic membership + invoice creation via db.batch()
 * - Session recording creates ₹0 booking + ₹0 invoice + deducts hours, and
 *   rolls back whole when the membership is inactive, expired or short of
 *   minutes at write time
 * - Idempotency key per session (booking.redemption_key, prefixed)
 * - Pre-check for existing active membership (throws 409 conflict)
 * - Admin membership list with tier/status filtering
 * - Customer-facing active/past membership split
 *
 * Tech Stack   : TypeScript, Drizzle ORM
 * Layer        : Data Access
 *
 * Dependencies : drizzle-orm, nanoid, @rgss/errors, ../index, ../schema/auth,
 *                ../schema/booking, ../schema/invoice, ../schema/membership,
 *                ../schema/profile
 *
 * Notes        : Membership purchase invoices have no booking (bookingId null)
 *                and earn zero gems. Session bookings are always status 'completed'.
 ************************************************************/

import { conflict, ERROR_CODES } from '@rgss/errors'
import {
  HISTORICAL_SESSION_KEY_PREFIX,
  HISTORICAL_SESSION_LOOKBACK_DAYS,
  HISTORICAL_SESSION_MAX_MINUTES,
  type SettlementSetting,
} from '@rgss/types'
import { and, asc, count, desc, eq, gte, inArray, isNull, lte, sql } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import { nanoid } from 'nanoid'
import { db } from '../index'
import { user } from '../schema/auth'
import { booking, bookingService, bookingStatusLog } from '../schema/booking'
import { branch } from '../schema/branch'
import { invoice } from '../schema/invoice'
import { spaMembership, spaMembershipTier } from '../schema/membership'
import { membershipSessionCompletion } from '../schema/membership-session-completion'
import { staffProfile } from '../schema/profile'
import { auditLog } from '../schema/system'
import { isBranchAvailabilityRefusal, serviceNoLongerOffered } from './catalogue-availability'
import { refreshCustomerStatsStatement } from './customer-stats'
import { findDriverError, isConstraintViolation, isGuardAbort, SQLSTATE } from './driver-errors'
import { type InvoiceIssue, type InvoiceIssueLine, issueInvoiceStatements } from './invoice-issue'
import {
  type AssigneeRefusal,
  assigneeRefusal,
  type BookingServiceAssignment,
  bookingServiceAssignmentsAreCurrent,
} from './reassignments'

// The branch that sold a membership (multi-branch R9, route inventory gap 5).
// A row written before selling_branch_id existed falls back to its purchase
// invoice's branch, which is the same branch: 0007 backfills it that way, and
// this covers rows that older code writes until the column is enforced.
const sellingBranchIdSql = sql<
  string | null
>`coalesce(${spaMembership.sellingBranchId}, (select ${invoice.branchId} from ${invoice} where ${invoice.id} = ${spaMembership.invoiceId}))`

function sellingBranchOf(id: string | null, name: string | null) {
  return id !== null && name !== null ? { id, name } : null
}

type NewMembership = typeof spaMembership.$inferInsert
type NewBooking = typeof booking.$inferInsert
type NewBookingService = typeof bookingService.$inferInsert

type MembershipStatus = (typeof spaMembership.$inferSelect)['status']

// Membership tiers in display order: the active ones for the sale form, or
// every tier for the tiers screen and the list filter.
export async function getMembershipTiers(options: { includeInactive?: boolean } = {}) {
  return db
    .select()
    .from(spaMembershipTier)
    .where(options.includeInactive ? undefined : eq(spaMembershipTier.isActive, true))
    .orderBy(asc(spaMembershipTier.displayOrder), asc(spaMembershipTier.name))
}

// One tier, active or not, or null.
export async function getMembershipTierById(id: string) {
  const rows = await db
    .select()
    .from(spaMembershipTier)
    .where(eq(spaMembershipTier.id, id))
    .limit(1)
  return rows[0] ?? null
}

type MembershipTierRow = typeof spaMembershipTier.$inferSelect

/** The writable tier fields, as stored (hours as minutes). */
export type MembershipTierValues = {
  name: string
  defaultHoursMinutes: number
  defaultPricePaise: number
  defaultValidityDays: number
  sacCode: string
  isActive: boolean
  displayOrder: number
}

const TIER_NAME_UNIQUE = 'spa_membership_tier_name_unique'
const TIER_SLUG_UNIQUE = 'spa_membership_tier_slug_unique'

function duplicateTierName(name: string) {
  return conflict(ERROR_CODES.CONFLICT, `A tier called ${name} already exists.`)
}

// Create a tier. A slug another name already uses gets a short suffix; a name
// that already exists is a 409.
export async function createMembershipTier(
  values: MembershipTierValues & { slug: string },
): Promise<MembershipTierRow> {
  for (const slug of [values.slug, `${values.slug}-${nanoid(4).toLowerCase()}`]) {
    try {
      const [created] = await db
        .insert(spaMembershipTier)
        .values({ ...values, slug })
        .returning()
      return created as MembershipTierRow
    } catch (error) {
      if (isConstraintViolation(error, SQLSTATE.uniqueViolation, [TIER_NAME_UNIQUE])) {
        throw duplicateTierName(values.name)
      }
      if (!isConstraintViolation(error, SQLSTATE.uniqueViolation, [TIER_SLUG_UNIQUE])) {
        throw error
      }
    }
  }
  throw duplicateTierName(values.name)
}

// Change a tier's fields; later sales use them, existing memberships keep
// their own values (R9.4). Null when there is no such tier.
export async function updateMembershipTier(
  id: string,
  patch: Partial<MembershipTierValues>,
): Promise<MembershipTierRow | null> {
  try {
    const [updated] = await db
      .update(spaMembershipTier)
      .set(patch)
      .where(eq(spaMembershipTier.id, id))
      .returning()
    return updated ?? null
  } catch (error) {
    if (patch.name && isConstraintViolation(error, SQLSTATE.uniqueViolation, [TIER_NAME_UNIQUE])) {
      throw duplicateTierName(patch.name)
    }
    throw error
  }
}

// A single membership with the owning customer's name/email, its tier and the
// branch that sold it, or null if not found. Session history is fetched
// separately via getMembershipSessions.
export async function getMembershipById(id: string) {
  const rows = await db
    .select({
      membership: spaMembership,
      customerName: user.name,
      customerEmail: user.email,
      tier: spaMembershipTier,
      sellingBranchId: sellingBranchIdSql,
      sellingBranchName: branch.name,
    })
    .from(spaMembership)
    .innerJoin(user, eq(spaMembership.customerId, user.id))
    .innerJoin(spaMembershipTier, eq(spaMembership.tierId, spaMembershipTier.id))
    .leftJoin(branch, eq(branch.id, sellingBranchIdSql))
    .where(eq(spaMembership.id, id))
    .limit(1)

  const found = rows[0]
  if (!found) {
    return null
  }

  return {
    ...found.membership,
    sellingBranchId: found.sellingBranchId,
    sellingBranch: sellingBranchOf(found.sellingBranchId, found.sellingBranchName),
    customerName: found.customerName,
    customerEmail: found.customerEmail,
    tier: found.tier,
  }
}

type MembershipFilters = {
  tier?: string // tier id
  status?: string
}

// Admin membership list, each flattened with the customer name, tier name and
// selling branch, newest first. Memberships are shared by every branch, so
// this lists them all; callers decide who sees what each was sold for.
// Optional filters narrow by tier id and/or status.
export async function getMemberships(filters: MembershipFilters = {}) {
  const conditions = []
  if (filters.tier) {
    conditions.push(eq(spaMembership.tierId, filters.tier))
  }
  if (filters.status) {
    conditions.push(eq(spaMembership.status, filters.status as MembershipStatus))
  }

  const rows = await db
    .select({
      membership: spaMembership,
      customerName: user.name,
      tierName: spaMembershipTier.name,
      sellingBranchId: sellingBranchIdSql,
      sellingBranchName: branch.name,
    })
    .from(spaMembership)
    .innerJoin(user, eq(spaMembership.customerId, user.id))
    .innerJoin(spaMembershipTier, eq(spaMembership.tierId, spaMembershipTier.id))
    .leftJoin(branch, eq(branch.id, sellingBranchIdSql))
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(spaMembership.createdAt), desc(spaMembership.id))

  return rows.map((r) => ({
    ...r.membership,
    sellingBranchId: r.sellingBranchId,
    sellingBranch: sellingBranchOf(r.sellingBranchId, r.sellingBranchName),
    customerName: r.customerName,
    tierName: r.tierName,
  }))
}

/**
 * The selling branch's usable membership pool at the observation instant.
 * Purchased minutes are net of those refunded (credit notes on the purchase,
 * FD-9), so purchased − used − held = available, as the snapshot contract
 * checks.
 */
export async function getBranchMembershipBalances(branchId: string, observed: Date) {
  const expiresThrough = new Date(observed.getTime() + 30 * 24 * 60 * 60 * 1000)
  const purchased = sql`${spaMembership.totalHoursMinutes} - ${spaMembership.surrenderedMinutes}`
  const available = sql`${purchased} - ${spaMembership.usedHoursMinutes} - ${spaMembership.reservedMinutes}`
  const [balances] = await db
    .select({
      activeCount: count(),
      purchasedMinutes: sql`coalesce(sum(${purchased}), 0)`.mapWith(Number),
      usedMinutes: sql`coalesce(sum(${spaMembership.usedHoursMinutes}), 0)`.mapWith(Number),
      heldMinutes: sql`coalesce(sum(${spaMembership.reservedMinutes}), 0)`.mapWith(Number),
      availableMinutes: sql`coalesce(sum(${available}), 0)`.mapWith(Number),
      expiringAvailableMinutes:
        sql`coalesce(sum(${available}) filter (where ${lte(spaMembership.expiresAt, expiresThrough)}), 0)`.mapWith(
          Number,
        ),
    })
    .from(spaMembership)
    .where(
      and(
        eq(sellingBranchIdSql, branchId),
        eq(spaMembership.status, 'active'),
        lte(spaMembership.startsAt, observed),
        gte(spaMembership.expiresAt, observed),
      ),
    )
  if (
    !balances ||
    Object.values(balances).some((value) => !Number.isSafeInteger(value) || value < 0)
  )
    throw new Error('Invalid membership balance totals')
  return balances
}

/** A membership as its customer sees it: no tier and no usual price (R9.1, MS-17). */
export type OwnMembership = {
  id: string
  membershipNumber: string
  totalHoursMinutes: number
  usedHoursMinutes: number
  /** Held by sessions booked or in progress; free = total − used − reserved − surrendered. */
  reservedMinutes: number
  /** Given up for refunds of the purchase (credit notes, FD-9). */
  surrenderedMinutes: number
  pricePaidPaise: number
  startsAt: Date
  expiresAt: Date
  status: MembershipStatus
  /** Where it was bought; the hours can be used at any branch. */
  sellingBranchName: string | null
}

// The customer's own memberships, split into the single active one (if any)
// and past ones (expired or cancelled), newest first. Only the columns a
// customer may see are read.
export async function getOwnMemberships(
  customerId: string,
): Promise<{ active: OwnMembership | null; past: OwnMembership[] }> {
  const rows = await db
    .select({
      id: spaMembership.id,
      membershipNumber: spaMembership.membershipNumber,
      totalHoursMinutes: spaMembership.totalHoursMinutes,
      usedHoursMinutes: spaMembership.usedHoursMinutes,
      reservedMinutes: spaMembership.reservedMinutes,
      surrenderedMinutes: spaMembership.surrenderedMinutes,
      pricePaidPaise: spaMembership.pricePaidPaise,
      startsAt: spaMembership.startsAt,
      expiresAt: spaMembership.expiresAt,
      status: spaMembership.status,
      sellingBranchName: branch.name,
    })
    .from(spaMembership)
    .leftJoin(branch, eq(branch.id, sellingBranchIdSql))
    .where(eq(spaMembership.customerId, customerId))
    .orderBy(desc(spaMembership.createdAt), desc(spaMembership.id))

  return {
    active: rows.find((m) => m.status === 'active') ?? null,
    past: rows.filter((m) => m.status !== 'active'),
  }
}

// The single active membership for a customer, or null. The DB enforces at most
// one active membership per customer via a partial unique index.
export async function getActiveMembershipForCustomer(customerId: string) {
  const rows = await db
    .select()
    .from(spaMembership)
    .where(and(eq(spaMembership.customerId, customerId), eq(spaMembership.status, 'active')))
    .limit(1)

  return rows[0] ?? null
}

// The sessions that count against a membership's minutes, newest first: those
// completed (their minutes consumed) and those booked or in progress (their
// minutes held, 0026). Each comes with the name of the branch that performs it
// (any branch: the hours are shared), its status and its booking_service
// snapshot rows (service name, duration, staff name). Cancelled, rejected,
// no-show and rescheduled sessions released their minutes and are left out.
const MEMBERSHIP_SESSION_STATUSES = ['confirmed', 'in_progress', 'completed'] as const

export async function getMembershipSessions(membershipId: string, invoiceBranchId?: string) {
  const rows = await db
    .select({ session: booking, branchName: branch.name, invoiceId: invoice.id })
    .from(booking)
    .innerJoin(branch, eq(branch.id, booking.branchId))
    .leftJoin(
      invoice,
      and(
        eq(invoice.bookingId, booking.id),
        invoiceBranchId === undefined ? sql`false` : eq(invoice.branchId, invoiceBranchId),
        eq(invoice.branchId, booking.branchId),
        eq(invoice.invoiceType, 'membership_session'),
      ),
    )
    .where(
      and(
        eq(booking.spaMembershipId, membershipId),
        inArray(booking.status, [...MEMBERSHIP_SESSION_STATUSES]),
      ),
    )
    .orderBy(desc(booking.bookingDate), desc(booking.createdAt))
  const bookings = rows.map((r) => ({
    ...r.session,
    branchName: r.branchName,
    ...(r.invoiceId ? { invoiceId: r.invoiceId } : {}),
  }))

  if (bookings.length === 0) {
    return []
  }

  const bookingIds = bookings.map((b) => b.id)
  const services = await db
    .select({
      bookingId: bookingService.bookingId,
      serviceId: bookingService.serviceId,
      serviceNameSnapshot: bookingService.serviceNameSnapshot,
      durationMinutes: bookingService.durationMinutes,
      staffId: bookingService.staffId,
      staffName: user.name,
      displayOrder: bookingService.displayOrder,
    })
    .from(bookingService)
    .leftJoin(staffProfile, eq(bookingService.staffId, staffProfile.id))
    .leftJoin(user, eq(staffProfile.userId, user.id))
    .where(inArray(bookingService.bookingId, bookingIds))
    .orderBy(asc(bookingService.displayOrder))

  return bookings.map((b) => ({
    ...b,
    services: services.filter((s) => s.bookingId === b.id),
  }))
}

type CreateMembershipWithInvoiceParams = {
  membershipNumber: string
  customerId: string
  tierId: string
  tierNameSnapshot: string
  /** The tier's usual hours and price at sale time (agreed-versus-usual). */
  tierUsualHoursMinutes: number
  tierUsualPricePaise: number
  totalHoursMinutes: number
  pricePaidPaise: number
  startsAt: Date
  expiresAt: Date
  createdBy: string
  notes?: string | null
  /** The selling branch: it issues the purchase invoice. */
  branchId: string
  /**
   * The purchase invoice: amounts, tax point, financial year and review
   * status, computed by @rgss/business (prepareInvoiceTax).
   */
  invoice: Omit<
    InvoiceIssue,
    'id' | 'branchId' | 'bookingId' | 'customerId' | 'invoiceType' | 'gemsEarned'
  >
  /**
   * Its one line. The name the customer reads gives the hours and expiry,
   * never the tier (R9.1).
   */
  invoiceLine: Omit<InvoiceIssueLine, 'serviceId' | 'staffNameSnapshot' | 'displayOrder'>
}

function membershipAlreadyActive() {
  return conflict(
    ERROR_CODES.MEMBERSHIP_ALREADY_ACTIVE,
    'This customer already has an active membership',
  )
}

// Create a membership and its membership_purchase invoice atomically. neon-http
// has no interactive transactions, so we use db.batch() — one server-side
// transaction. The membership and invoice ids are pre-generated so the membership
// can carry its invoiceId and the invoice_item can reference the invoice within
// the same batch. A membership_purchase invoice has no booking (bookingId null)
// and earns zero gems. Throws MEMBERSHIP_ALREADY_ACTIVE (409) if the customer
// already has an active membership.
export async function createMembershipWithInvoice(params: CreateMembershipWithInvoiceParams) {
  const existing = await getActiveMembershipForCustomer(params.customerId)
  if (existing) {
    throw membershipAlreadyActive()
  }

  const membershipId = nanoid()
  const invoiceId = nanoid()

  const membershipValues: NewMembership = {
    id: membershipId,
    membershipNumber: params.membershipNumber,
    customerId: params.customerId,
    tierId: params.tierId,
    tierNameSnapshot: params.tierNameSnapshot,
    tierUsualHoursMinutes: params.tierUsualHoursMinutes,
    tierUsualPricePaise: params.tierUsualPricePaise,
    // The same branch as the purchase invoice, by construction.
    sellingBranchId: params.branchId,
    totalHoursMinutes: params.totalHoursMinutes,
    pricePaidPaise: params.pricePaidPaise,
    startsAt: params.startsAt,
    expiresAt: params.expiresAt,
    status: 'active',
    createdBy: params.createdBy,
    invoiceId,
    notes: params.notes ?? null,
  }

  // The selling branch issues the purchase invoice: its next number, its
  // issuer snapshot, the line's tax facts (multi-branch R6). No gems.
  const { counter, insertInvoice, insertLines, insertSnapshot } = issueInvoiceStatements(
    {
      ...params.invoice,
      id: invoiceId,
      branchId: params.branchId,
      bookingId: null,
      customerId: params.customerId,
      invoiceType: 'membership_purchase',
      gemsEarned: 0,
    },
    [{ ...params.invoiceLine, serviceId: null, staffNameSnapshot: null, displayOrder: 0 }],
  )

  // The paid purchase invoice counts toward the customer's LTV, so the CRM KPI
  // recompute runs last in the same atomic batch (see customer-stats.ts).
  const statements: [BatchItem<'pg'>, ...BatchItem<'pg'>[]] = [
    db.insert(spaMembership).values(membershipValues).returning(),
    counter,
    insertInvoice,
  ]
  if (insertLines) {
    statements.push(insertLines)
  }
  statements.push(insertSnapshot)
  statements.push(refreshCustomerStatsStatement(params.customerId))
  const results = await db.batch(statements).catch((error: unknown) => {
    // Another sale may commit after the active membership pre-check.
    if (
      isConstraintViolation(error, SQLSTATE.uniqueViolation, ['spa_membership_active_customer_idx'])
    ) {
      throw membershipAlreadyActive()
    }
    throw error
  })

  return {
    membership: (
      results[0] as (typeof spaMembership.$inferSelect)[]
    )[0] as typeof spaMembership.$inferSelect,
    invoice: (results[2] as (typeof invoice.$inferSelect)[])[0] as typeof invoice.$inferSelect,
  }
}

type SessionServiceInput = {
  serviceId: string
  staffId?: string | null
  serviceNameSnapshot: string
  staffNameSnapshot?: string | null
  durationMinutes: number
}

/** A session line's tax facts at ₹0: its SAC code and the rate in force (TX-07). */
type SessionLineTax = Pick<InvoiceIssueLine, 'sacCode' | 'taxVersionId' | 'rateBps'>

type RecordMembershipSessionParams = {
  membershipId: string
  bookingNumber: string
  branchId: string
  customerId: string
  bookingDate: Date
  startTime: string
  endTime: string
  notes?: string | null
  services: SessionServiceInput[]
  /** Who recorded the session; on its status log. */
  recordedById: string
  /**
   * 'now' (default): "Record now", in progress from now. 'ahead': booked for
   * its planned date and times, confirmed; it starts from its booking.
   */
  when?: 'now' | 'ahead'
  /** The branch settings revision that accepted a session booked ahead. */
  settingsRevision?: number | null
} & (
  | { idempotencyKey: string; requestFingerprint: string }
  | { idempotencyKey?: null; requestFingerprint?: never }
)

export type RecordMembershipSessionResult =
  | {
      ok: true
      booking: typeof booking.$inferSelect
      // Read in the same transaction, after this session's hold.
      remainingMinutes: number
    }
  // When the write ran, the membership was not active, had expired, or no
  // longer had the minutes free. Nothing was written.
  | { ok: false; reason: 'unavailable' }
  // An earlier request already used this idempotency key. Nothing was written.
  | { ok: false; reason: 'duplicate_key' }
  // The database refused the assignee (0014, 0028). Nothing was written.
  | { ok: false; reason: 'staff'; refusal: AssigneeRefusal }

// The session idempotency key lives in booking.redemption_key, whose partial
// unique index (booking_redemption_key_uidx) already de-dupes gems
// redemptions. The prefix keeps the two key spaces apart, and replay lookups
// also require a session of the same membership, so a key from anywhere else
// never resolves to a session.
const REDEMPTION_KEY_INDEX = 'booking_redemption_key_uidx'
const SESSION_RECORD_ENTITY = 'membership_session_recording'
// What the database refuses a new hold with (0025, 0026): too few minutes
// free, or a membership that can't be used at the session's start.
const HOLD_REFUSALS = ['spa_membership_reserved_check', 'membership_hold_validity'] as const

function sessionKey(idempotencyKey: string, historical = false): string {
  return `${historical ? HISTORICAL_SESSION_KEY_PREFIX : 'msess:'}${idempotencyKey}`
}

type MinuteBalance = { total: number; used: number; reserved: number; surrendered: number }

/**
 * Minutes free on a membership: purchased, less consumed, less held, less
 * given up for refunds of the purchase (finance-platform FD-9).
 */
function freeMinutes(m: MinuteBalance | undefined): number {
  return m ? m.total - m.used - m.reserved - m.surrendered : 0
}

const balanceColumns = {
  total: spaMembership.totalHoursMinutes,
  used: spaMembership.usedHoursMinutes,
  reserved: spaMembership.reservedMinutes,
  surrendered: spaMembership.surrenderedMinutes,
}

// "Record now": start a membership session at the delivering branch, in one
// transaction. The booking goes in as in progress, started now; the database
// holds its minutes from the membership when it is written (0026), refusing
// a membership that isn't active, isn't valid now or hasn't the minutes free.
// Booked ahead (`when: 'ahead'`), it goes in as confirmed for its planned
// slot instead, and validity is checked at that planned start; it starts later
// from its booking (startBooking), which checks validity again at that instant.
// Concurrent sessions serialize on the membership row and each checks the
// committed balance, so two receptionists can never hold the same minutes
// (MS-01). Completing the session (completeMembershipSession) consumes the
// hold and issues the ₹0 invoice and the settlement entry.
export async function recordMembershipSession(
  params: RecordMembershipSessionParams,
): Promise<RecordMembershipSessionResult> {
  const bookingId = nanoid()
  const now = new Date()
  const totalMinutes = params.services.reduce((sum, s) => sum + s.durationMinutes, 0)
  if (params.services.length === 0) {
    throw new Error('recordMembershipSession: a session has at least one service')
  }
  // Booked ahead, the session is confirmed and starts from its booking; the
  // database holds its minutes and checks validity at its planned start.
  const ahead = params.when === 'ahead'
  const status = ahead ? ('confirmed' as const) : ('in_progress' as const)

  const bookingValues: NewBooking = {
    id: bookingId,
    bookingNumber: params.bookingNumber,
    branchId: params.branchId,
    customerId: params.customerId,
    status,
    serviceType: 'spa',
    bookingDate: params.bookingDate,
    startTime: params.startTime,
    endTime: params.endTime,
    totalAmountPaise: 0,
    totalDurationMinutes: totalMinutes,
    isMembershipSession: true,
    spaMembershipId: params.membershipId,
    confirmedAt: now,
    startedAt: ahead ? null : now,
    settingsRevision: params.settingsRevision ?? null,
    notes: params.notes ?? null,
    redemptionKey: params.idempotencyKey ? sessionKey(params.idempotencyKey) : null,
  }

  const bookingServiceValues: NewBookingService[] = params.services.map((s, index) => ({
    bookingId,
    serviceId: s.serviceId,
    staffId: s.staffId ?? null,
    serviceNameSnapshot: s.serviceNameSnapshot,
    priceAtBookingPaise: 0,
    durationMinutes: s.durationMinutes,
    displayOrder: index,
  }))

  const results = await db
    .batch([
      // The hold is written with the booking; a reused idempotency key fails
      // on its unique index first, so a retry is a replay, not "no hours left".
      db.insert(booking).values(bookingValues).returning(),
      db.insert(bookingService).values(bookingServiceValues),
      db.insert(bookingStatusLog).values({
        bookingId,
        fromStatus: null,
        toStatus: status,
        changedById: params.recordedById,
        notes: ahead
          ? 'Membership session booked ahead'
          : 'Membership session recorded as starting now',
        settingsRevision: params.settingsRevision ?? null,
      }),
      // Same transaction, after the hold: the minutes this session leaves free.
      db
        .select(balanceColumns)
        .from(spaMembership)
        .where(eq(spaMembership.id, params.membershipId)),
      ...(params.idempotencyKey
        ? [
            db.insert(auditLog).values({
              actorId: params.recordedById,
              action: 'create',
              entityType: SESSION_RECORD_ENTITY,
              entityId: bookingId,
              branchId: params.branchId,
              newValues: {
                membershipId: params.membershipId,
                requestFingerprint: params.requestFingerprint,
              },
            }),
          ]
        : []),
    ])
    .catch((error: unknown) => {
      // A service stopped being offered at the branch after the route
      // checked (0034). Nothing was written.
      if (isBranchAvailabilityRefusal(error)) {
        throw serviceNoLongerOffered()
      }
      if (isConstraintViolation(error, SQLSTATE.checkViolation, HOLD_REFUSALS)) {
        return 'unavailable' as const
      }
      if (isConstraintViolation(error, SQLSTATE.uniqueViolation, [REDEMPTION_KEY_INDEX])) {
        return 'duplicate_key' as const
      }
      // The assignee can't take it now: left the branch, on leave, booked
      // then or still with another customer (0014, 0028).
      const refusal = assigneeRefusal(error)
      if (refusal) {
        return { refusal }
      }
      throw error
    })

  if (results === 'unavailable') {
    return { ok: false, reason: 'unavailable' }
  }
  if (results === 'duplicate_key') {
    return { ok: false, reason: 'duplicate_key' }
  }
  if ('refusal' in results) {
    return { ok: false, reason: 'staff', refusal: results.refusal }
  }

  return {
    ok: true,
    booking: results[0][0] as typeof booking.$inferSelect,
    remainingMinutes: freeMinutes(results[3][0]),
  }
}

type MembershipSessionCompletionKey = {
  key: string
  requestFingerprint: string
}

type CompleteMembershipSessionParams = {
  bookingId: string
  /** The delivering branch, which issues the session invoice. */
  branchId: string
  changedById: string
  idempotency?: MembershipSessionCompletionKey
  expectedAssignments?: readonly BookingServiceAssignment[]
  /**
   * The ₹0 session invoice's issue facts. Each line records its service's SAC
   * code and the rate in force, so a zero value is never read as exempt.
   */
  invoice: Pick<InvoiceIssue, 'taxPointAt' | 'financialYear' | 'taxReviewStatus'> & {
    lineTax: SessionLineTax[]
  }
  /** The booking's lines, in display order, with the names to snapshot. */
  lines: { serviceId: string; serviceNameSnapshot: string; staffNameSnapshot: string | null }[]
  /**
   * The Developer's settlement share, stored on the session's settlement
   * entry (R10): what the selling branch owes the delivering branch.
   */
  settlement: Pick<SettlementSetting, 'shareBps'>
}

export type CompleteMembershipSessionResult =
  | {
      ok: true
      booking: typeof booking.$inferSelect
      invoice: typeof invoice.$inferSelect
      remainingMinutes: number
    }
  // The booking wasn't an in-progress membership session at the branch when
  // the write ran (already completed, or never started). Nothing was written.
  | { ok: false; reason: 'not_in_progress' | 'duplicate_key' }

/** Read the original result only for the completing actor at the delivering branch. */
export async function getMembershipSessionCompletion(input: {
  bookingId: string
  branchId: string
  actorId: string
  key: string
}) {
  const rows = await db
    .select({
      booking,
      invoice: { invoiceNumber: invoice.invoiceNumber, taxReviewStatus: invoice.taxReviewStatus },
      remainingMinutes: membershipSessionCompletion.remainingMinutes,
      requestFingerprint: membershipSessionCompletion.requestFingerprint,
    })
    .from(membershipSessionCompletion)
    .innerJoin(booking, eq(booking.id, membershipSessionCompletion.bookingId))
    .innerJoin(
      invoice,
      and(eq(invoice.bookingId, booking.id), eq(invoice.branchId, booking.branchId)),
    )
    .where(
      and(
        eq(booking.id, input.bookingId),
        eq(booking.branchId, input.branchId),
        eq(booking.status, 'completed'),
        eq(invoice.invoiceType, 'membership_session'),
        eq(membershipSessionCompletion.actorId, input.actorId),
        eq(membershipSessionCompletion.idempotencyKey, input.key),
      ),
    )
    .limit(1)
  return rows[0] ?? null
}

// Complete a membership session in one transaction (MS-02): the booking moves
// from in progress to completed, which consumes its hold (0026 trigger); the
// ₹0 membership_session invoice is issued by the delivering branch with each
// line's SAC code and rate (TX-07); and the settlement entry records what the
// selling branch owes for the session (MS-20 to MS-23).
//
// The status move is guarded: when the booking isn't in progress any more,
// `1 / count(*)` divides by zero and nothing is written, so a double submit
// or a retry with another key completes nothing twice. The consumption locks
// the membership row until commit, so the entry's "minutes used before" is
// exact even when two sessions of one membership finish together: its value
// is floor(P(c+n)/T) − floor(Pc/T) on the price paid, and the same on the
// purchase invoice's GST for the GST share (TX-12), in 64-bit integers. A
// session at the selling branch is an internal entry. Mirrors
// membershipSessionValue in @rgss/business.
export async function completeMembershipSession(
  params: CompleteMembershipSessionParams,
): Promise<CompleteMembershipSessionResult> {
  const { bookingId, branchId } = params
  const assignmentGuard = params.expectedAssignments
    ? sql`AND (${bookingServiceAssignmentsAreCurrent(bookingId, params.expectedAssignments)})`
    : sql``
  const complete = db.execute(sql`
    WITH done AS (
      UPDATE booking
         SET status = 'completed', completed_at = now(), updated_at = now()
       WHERE id = ${bookingId}
         AND branch_id = ${branchId}
         AND is_membership_session
         AND status = 'in_progress'
         ${assignmentGuard}
      RETURNING id
    )
    SELECT 1 / count(*)::int AS ok FROM done
  `)

  const customer = await db
    .select({ customerId: booking.customerId })
    .from(booking)
    .where(and(eq(booking.id, bookingId), eq(booking.branchId, branchId)))
    .limit(1)
  const customerId = customer[0]?.customerId
  if (!customerId) {
    return { ok: false, reason: 'not_in_progress' }
  }

  const result = await finishMembershipSession(params, customerId, [
    complete,
    db.insert(bookingStatusLog).values({
      bookingId,
      fromStatus: 'in_progress',
      toStatus: 'completed',
      changedById: params.changedById,
      notes: 'Membership session completed',
    }),
  ]).catch((error: unknown) => {
    if (isGuardAbort(error) || findDriverError(error, [SQLSTATE.lockNotAvailable])) return null
    if (
      isConstraintViolation(error, SQLSTATE.uniqueViolation, [
        'membership_session_completion_actor_key',
      ])
    ) {
      return { ok: false as const, reason: 'duplicate_key' as const }
    }
    throw error
  })
  return result ?? { ok: false, reason: 'not_in_progress' }
}

async function finishMembershipSession(
  params: CompleteMembershipSessionParams,
  customerId: string,
  writes: [BatchItem<'pg'>, ...BatchItem<'pg'>[]],
) {
  const { bookingId, branchId } = params
  const invoiceId = nanoid()
  if (params.invoice.lineTax.length !== params.lines.length) {
    throw new Error('Membership session needs one tax classification per service')
  }

  const { counter, insertInvoice, insertLines, insertSnapshot } = issueInvoiceStatements(
    {
      id: invoiceId,
      branchId,
      bookingId,
      customerId,
      invoiceType: 'membership_session',
      paymentMethod: 'cash',
      subtotalPaise: 0,
      discountAmountPaise: 0,
      taxableValuePaise: 0,
      gstAmountPaise: 0,
      cgstPaise: 0,
      sgstPaise: 0,
      totalAmountPaise: 0,
      gemsEarned: 0,
      taxPointAt: params.invoice.taxPointAt,
      financialYear: params.invoice.financialYear,
      taxReviewStatus: params.invoice.taxReviewStatus,
    },
    params.lines.map((line, index) => {
      const tax = params.invoice.lineTax[index] as SessionLineTax
      return {
        serviceId: line.serviceId,
        serviceNameSnapshot: line.serviceNameSnapshot,
        staffNameSnapshot: line.staffNameSnapshot,
        quantity: 1,
        unitPricePaise: 0,
        totalPricePaise: 0,
        displayOrder: index,
        ...tax,
        discountPaise: 0,
        taxableValuePaise: 0,
        taxPaise: 0,
        cgstPaise: 0,
        sgstPaise: 0,
      }
    }),
  )
  if (!insertLines) {
    throw new Error('completeMembershipSession: a session has at least one service')
  }

  const entry = db.execute(sql`
    WITH held AS (
      SELECT h.spa_membership_id AS membership_id, h.branch_id, h.minutes,
             m.used_hours_minutes AS used, m.total_hours_minutes AS total,
             m.price_paid_paise::bigint AS price, m.invoice_id,
             coalesce(m.selling_branch_id,
                      (SELECT i.branch_id FROM invoice i WHERE i.id = m.invoice_id),
                      h.branch_id) AS selling_branch_id
        FROM membership_hold h
        JOIN spa_membership m ON m.id = h.spa_membership_id
       WHERE h.booking_id = ${bookingId}
         AND h.state = 'consumed'
    ),
    valued AS (
      SELECT x.*,
             (x.price * x.used) / x.total - (x.price * (x.used - x.minutes)) / x.total AS value,
             (p.gst * x.used) / x.total - (p.gst * (x.used - x.minutes)) / x.total AS gst
        FROM held x
       CROSS JOIN LATERAL (
         SELECT coalesce((SELECT i.gst_amount_paise FROM invoice i WHERE i.id = x.invoice_id),
                         0)::bigint AS gst
       ) p
    )
    INSERT INTO settlement_entry
      (kind, owing_branch_id, owed_branch_id, spa_membership_id, booking_id, minutes,
       value_paise, gst_share_paise, amount_owed_paise, share_bps, created_by)
    SELECT 'membership_session', v.selling_branch_id, v.branch_id, v.membership_id, ${bookingId},
           v.minutes, v.value, v.gst,
           ((v.value - v.gst) * ${params.settlement.shareBps}::int) / 10000,
           ${params.settlement.shareBps}::int, ${params.changedById}
      FROM valued v
  `)

  const results = await db.batch([
    ...writes,
    ...(params.idempotency
      ? [
          db.execute(sql`
          INSERT INTO membership_session_completion
            (booking_id, actor_id, idempotency_key, request_fingerprint, remaining_minutes)
          SELECT b.id, ${params.changedById}, ${params.idempotency.key}::uuid,
                 ${params.idempotency.requestFingerprint},
                 m.total_hours_minutes - m.used_hours_minutes - m.reserved_minutes
            FROM booking b
            JOIN spa_membership m ON m.id = b.spa_membership_id
           WHERE b.id = ${bookingId} AND b.branch_id = ${branchId}
        `),
        ]
      : []),
    counter,
    insertInvoice,
    insertLines,
    insertSnapshot,
    entry,
    // A completed session is a visit: recompute the CRM KPIs after it.
    refreshCustomerStatsStatement(customerId),
    db.select().from(booking).where(eq(booking.id, bookingId)),
    db
      .select(balanceColumns)
      .from(spaMembership)
      .where(
        sql`${spaMembership.id} = (select ${booking.spaMembershipId} from ${booking} where ${booking.id} = ${bookingId})`,
      ),
  ])

  return {
    ok: true as const,
    booking: (results.at(-2) as (typeof booking.$inferSelect)[])[0] as typeof booking.$inferSelect,
    invoice: (results.at(-7) as (typeof invoice.$inferSelect)[])[0] as typeof invoice.$inferSelect,
    remainingMinutes: freeMinutes((results.at(-1) as MinuteBalance[])[0]),
  }
}

type HistoricalMembershipSession = Omit<CompleteMembershipSessionParams, 'bookingId' | 'lines'> & {
  membershipId: string
  customerId: string
  bookingNumber: string
  staffId: string
  actualStart: Date
  actualEnd: Date
  /** Reason for late entry and reference to reviewed historical eligibility evidence. */
  reason: string
  evidenceReference: string
  idempotencyKey: string
  requestFingerprint: string
  lines: (CompleteMembershipSessionParams['lines'][number] & { durationMinutes: number })[]
}

export async function listStaffForHistoricalSession() {
  return db
    .select({ id: staffProfile.id, name: user.name, active: staffProfile.isActive })
    .from(staffProfile)
    .innerJoin(user, eq(staffProfile.userId, user.id))
    .orderBy(asc(user.name), asc(staffProfile.id))
}

/** Issue an omitted session as completed history in one transaction. */
export async function recordHistoricalMembershipSession(params: HistoricalMembershipSession) {
  const { branchId, membershipId, customerId, staffId, actualStart, actualEnd, changedById } =
    params
  const bookingId = nanoid()
  const minutes = params.lines.reduce((total, line) => total + line.durationMinutes, 0)
  const started = actualStart.toISOString()
  const ended = actualEnd.toISOString()

  // Serialize for a membership before checking its historical intervals. The
  // existing staff_work exclusions cover concurrent writes on the staff side.
  const lockBranch = db.execute(sql`SELECT id FROM ${branch} WHERE id = ${branchId} FOR SHARE`)
  const lockMembership = db.execute(sql`
    SELECT id FROM ${spaMembership} WHERE id = ${membershipId} FOR UPDATE
  `)
  const insertBooking = db.execute(sql`
    WITH inserted AS (
      INSERT INTO booking
        (id, booking_number, branch_id, customer_id, status, service_type, booking_date,
         start_time, end_time, total_amount_paise, total_duration_minutes, is_membership_session,
         spa_membership_id, redemption_key, started_at, completed_at)
      SELECT ${bookingId}, ${params.bookingNumber}, ${branchId}, m.customer_id, 'completed', 'spa',
        (t.started AT TIME ZONE 'Asia/Kolkata')::date,
        (t.started AT TIME ZONE 'Asia/Kolkata')::time,
        (t.ended AT TIME ZONE 'Asia/Kolkata')::time,
        0, ${minutes}, true, m.id, ${sessionKey(params.idempotencyKey, true)}, t.started, t.ended
      FROM spa_membership m
      JOIN branch br ON br.id = ${branchId} AND br.status = 'operational'
      JOIN staff_profile sp ON sp.id = ${staffId}
      JOIN "user" actor ON actor.id = ${changedById} AND actor.role = 'developer'
      CROSS JOIN (SELECT ${started}::timestamptz AS started, ${ended}::timestamptz AS ended) t
      WHERE m.id = ${membershipId} AND m.customer_id = ${customerId} AND m.status <> 'cancelled'
        AND t.started BETWEEN m.starts_at AND m.expires_at
        AND t.started >= now() - make_interval(days => ${HISTORICAL_SESSION_LOOKBACK_DAYS})
        AND t.ended <= now()
        AND extract(epoch FROM t.ended - t.started) = ${minutes}::int * 60
        AND ${minutes}::int BETWEEN 1 AND ${HISTORICAL_SESSION_MAX_MINUTES}
        AND m.used_hours_minutes + m.reserved_minutes + ${minutes}::int <= m.total_hours_minutes
        AND NOT EXISTS (
          SELECT 1 FROM booking b
          WHERE b.spa_membership_id = m.id AND b.status IN ('completed', 'in_progress')
            AND CASE WHEN b.started_at IS NOT NULL AND b.status = 'in_progress'
              THEN tstzrange(b.started_at, NULL, '[)') && tstzrange(t.started, t.ended, '[)')
              WHEN b.started_at IS NOT NULL AND b.completed_at >= b.started_at
              THEN tstzrange(b.started_at, b.completed_at, '[)') && tstzrange(t.started, t.ended, '[)')
              ELSE booking_planned_during(b.booking_date, b.start_time, b.end_time)
                && tstzrange(t.started, t.ended, '[)')
            END
        )
      RETURNING id
    ) SELECT 1 / count(*)::int AS ok FROM inserted
  `)
  const serviceRows = params.lines.map((line, displayOrder) => ({
    bookingId,
    staffId,
    serviceId: line.serviceId,
    serviceNameSnapshot: line.serviceNameSnapshot,
    priceAtBookingPaise: 0,
    durationMinutes: line.durationMinutes,
    displayOrder,
  }))

  return finishMembershipSession({ ...params, bookingId }, customerId, [
    lockBranch,
    lockMembership,
    insertBooking,
    db.insert(bookingService).values(serviceRows),
    db.insert(bookingStatusLog).values({
      bookingId,
      fromStatus: null,
      toStatus: 'completed',
      changedById,
      notes: 'Historical membership session recorded',
    }),
    db.insert(auditLog).values({
      actorId: changedById,
      action: 'create',
      entityType: 'historical_membership_session',
      entityId: bookingId,
      branchId,
      newValues: {
        membershipId,
        staffId,
        actualStart: started,
        actualEnd: ended,
        minutes,
        reason: params.reason,
        evidenceReference: params.evidenceReference,
        requestFingerprint: params.requestFingerprint,
      },
    }),
  ]).catch((error: unknown) => {
    if (
      isGuardAbort(error) ||
      isConstraintViolation(error, SQLSTATE.checkViolation, HOLD_REFUSALS)
    ) {
      return { ok: false, reason: 'unavailable' } as const
    }
    if (isConstraintViolation(error, SQLSTATE.uniqueViolation, [REDEMPTION_KEY_INDEX])) {
      return { ok: false, reason: 'duplicate_key' } as const
    }
    if (isBranchAvailabilityRefusal(error)) throw serviceNoLongerOffered()
    if (assigneeRefusal(error)) return { ok: false, reason: 'staff' } as const
    throw error
  })
}

// The session that an earlier request recorded on this membership with this
// idempotency key, with what a replay needs: the booking, its invoice once it
// has completed, its service lines (so the caller can check the retry asks
// for the same session) and the minutes the membership has free now. Null
// when the key has not recorded a session on this membership.
async function readSessionByKey(
  membershipId: string,
  idempotencyKey: string,
  branchId: string,
  historical = false,
) {
  const rows = await db
    .select()
    .from(booking)
    .where(
      and(
        eq(booking.redemptionKey, sessionKey(idempotencyKey, historical)),
        eq(booking.spaMembershipId, membershipId),
        eq(booking.branchId, branchId),
        eq(booking.isMembershipSession, true),
      ),
    )
    .limit(1)
  const found = rows[0]
  if (!found) {
    return null
  }

  const [services, invoices, balances] = await Promise.all([
    db
      .select({
        serviceId: bookingService.serviceId,
        durationMinutes: bookingService.durationMinutes,
        staffId: bookingService.staffId,
      })
      .from(bookingService)
      .where(eq(bookingService.bookingId, found.id))
      .orderBy(asc(bookingService.displayOrder)),
    db.select().from(invoice).where(eq(invoice.bookingId, found.id)).limit(1),
    db
      .select(balanceColumns)
      .from(spaMembership)
      .where(eq(spaMembership.id, membershipId))
      .limit(1),
  ])

  return {
    booking: found,
    invoice: invoices[0] ?? null,
    services,
    remainingMinutes: freeMinutes(balances[0]),
  }
}

export async function getMembershipSessionByKey(
  membershipId: string,
  idempotencyKey: string,
  branchId: string,
) {
  const recorded = await readSessionByKey(membershipId, idempotencyKey, branchId)
  if (!recorded) return null

  const bookingId = recorded.booking.id
  const [receipt] = await db
    .select({ fingerprint: sql<string | null>`${auditLog.newValues}->>'requestFingerprint'` })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.entityType, SESSION_RECORD_ENTITY),
        eq(auditLog.entityId, bookingId),
        eq(auditLog.branchId, branchId),
        eq(auditLog.action, 'create'),
      ),
    )
    .orderBy(asc(auditLog.createdAt), asc(auditLog.id))
    .limit(1)
  if (receipt) return { ...recorded, replay: { kind: 'fingerprint' as const, ...receipt } }

  // Older sessions did not capture the request. The creation event still
  // proves who recorded it and how. A moved booking no longer proves its
  // original slot, so it is unsafe to replay from the current slot.
  const [origin] = await db
    .select({
      actorId: bookingStatusLog.changedById,
      status: bookingStatusLog.toStatus,
      moved: sql<boolean>`exists (select 1 from ${bookingStatusLog}
        where ${bookingStatusLog.bookingId} = ${bookingId}
          and ${bookingStatusLog.notes} like 'Rescheduled to %')`,
    })
    .from(bookingStatusLog)
    .where(
      and(
        eq(bookingStatusLog.bookingId, bookingId),
        isNull(bookingStatusLog.fromStatus),
        inArray(bookingStatusLog.toStatus, ['confirmed', 'in_progress']),
      ),
    )
    .orderBy(asc(bookingStatusLog.createdAt), asc(bookingStatusLog.id))
    .limit(1)
  return { ...recorded, replay: { kind: 'legacy' as const, origin: origin ?? null } }
}

export async function getHistoricalMembershipSessionByKey(
  membershipId: string,
  idempotencyKey: string,
  branchId: string,
) {
  const recorded = await readSessionByKey(membershipId, idempotencyKey, branchId, true)
  if (!recorded?.invoice) return null

  const [record] = await db
    .select({ fingerprint: sql<string>`${auditLog.newValues}->>'requestFingerprint'` })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.entityType, 'historical_membership_session'),
        eq(auditLog.entityId, recorded.booking.id),
        eq(auditLog.branchId, branchId),
      ),
    )
    .limit(1)

  return record ? { ...recorded, fingerprint: record.fingerprint } : null
}

// Cancel an active membership sold at `sellingBranchId`, appending the reason
// to its notes, in one transaction (MS-13). Its sessions still to happen are
// cancelled first, which gives their minutes back (0026), each with a status
// log entry by the person cancelling. A session in progress blocks the
// cancellation: the database refuses to cancel a membership whose minutes are
// still held. When the membership isn't active (any more) or wasn't sold
// there, nothing changes, so two concurrent cancellations, or a cancellation
// racing expiry, apply once.
export type CancelMembershipResult =
  | {
      ok: true
      membership: { id: string; status: MembershipStatus }
      /** Sessions still to happen that were cancelled with it. */
      cancelledSessions: number
    }
  | { ok: false; reason: 'not_active' | 'session_in_progress' }

const SESSION_CANCELLED = 'The membership was cancelled'

export async function cancelMembership(params: {
  id: string
  sellingBranchId: string
  reason: string
  actorId: string
}): Promise<CancelMembershipResult> {
  const { id, sellingBranchId, reason, actorId } = params

  const sessions = db.execute<{ cancelled: number }>(sql`
    WITH target AS (
      SELECT m.id
        FROM spa_membership m
       WHERE m.id = ${id}
         AND m.status = 'active'
         AND coalesce(m.selling_branch_id,
                      (SELECT i.branch_id FROM invoice i WHERE i.id = m.invoice_id))
             = ${sellingBranchId}
    ),
    unstarted AS (
      SELECT b.id, b.status
        FROM booking b
       WHERE b.spa_membership_id IN (SELECT id FROM target)
         AND b.is_membership_session
         AND b.status IN ('pending', 'confirmed')
         FOR UPDATE
    ),
    cancelled AS (
      UPDATE booking b
         SET status = 'cancelled', cancellation_reason = ${SESSION_CANCELLED},
             cancelled_at = now(), updated_at = now()
        FROM unstarted u
       WHERE b.id = u.id
      RETURNING b.id, u.status AS from_status
    ),
    logged AS (
      INSERT INTO booking_status_log (id, booking_id, from_status, to_status, changed_by_id, notes)
      SELECT gen_random_uuid()::text, c.id, c.from_status, 'cancelled', ${actorId},
             ${SESSION_CANCELLED}
        FROM cancelled c
      RETURNING 1
    )
    SELECT count(*)::int AS cancelled FROM logged
  `)

  const membership = db
    .update(spaMembership)
    .set({
      status: 'cancelled',
      notes: sql`coalesce(${spaMembership.notes} || chr(10), '') || ${`Cancelled: ${reason}`}`,
    })
    .where(
      and(
        eq(spaMembership.id, id),
        eq(spaMembership.status, 'active'),
        sql`${sellingBranchIdSql} = ${sellingBranchId}`,
      ),
    )
    .returning({ id: spaMembership.id, status: spaMembership.status })

  const results = await db.batch([sessions, membership]).catch((error: unknown) => {
    if (isConstraintViolation(error, SQLSTATE.checkViolation, ['spa_membership_cancel_holds'])) {
      return 'session_in_progress' as const
    }
    throw error
  })
  if (results === 'session_in_progress') {
    return { ok: false, reason: 'session_in_progress' }
  }

  const [counted, updated] = results
  const cancelled = updated[0]
  if (!cancelled) {
    return { ok: false, reason: 'not_active' }
  }
  return {
    ok: true,
    membership: cancelled,
    cancelledSessions: Number(counted.rows[0]?.cancelled ?? 0),
  }
}

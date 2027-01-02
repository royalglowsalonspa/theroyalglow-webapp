/************************************************************
 * Author       : KATABATHUNI BOSE
 * Date         : Created - 21-06-2026 & Updated - 21-06-2026
 *
 * Project      : theroyalglow-webapp
 * Module Name  : schedules
 * Scope        : Background Jobs
 *
 * Description  : Canonical definitions of the QStash *scheduled* jobs — the
 *                path each schedule POSTs to and its cron expression. The
 *                registration script (scripts/register-schedules.ts) reads this
 *                single source of truth so the crons and the route handlers can
 *                never drift apart. Count is 21: 8 original + 6 migrated from
 *                pg_cron + the service-catalogue drift reconciliation + the
 *                pending-booking closeout + the customer-stats reconcile + the
 *                missing-Manager reminder + the realtime-revocation sweep + the
 *                cross-branch settlement close + the staff overrun check.
 *
 * Responsibilities :
 * - Declare each scheduled job's route path + UTC cron + human description
 *
 * Features / Functionality :
 * - One JOB_SCHEDULES array consumed by the idempotent registration script
 *
 * Tech Stack   : TypeScript
 * Layer        : API Infrastructure (config)
 *
 * Dependencies : none
 *
 * Notes        : QStash crons run in UTC. India observes no DST, so
 *                IST = UTC + 5:30 always. Each entry documents its IST intent.
 *                Edit cron values here; re-run the registration script to apply.
 ************************************************************/

export interface JobSchedule {
  /** Stable id used to find + replace this schedule on re-registration. */
  key: string
  /** Route path the schedule POSTs to (appended to NEXT_PUBLIC_APP_URL). */
  path: string
  /** Cron expression in UTC. */
  cron: string
  /** Human description incl. the IST intent. */
  description: string
  /** May only be added by explicitly selecting the job. */
  optIn?: true
}

// The QStash scheduled jobs (8 original + 6 migrated from pg_cron + 1 drift
// reconciliation safety net + 2 booking/CRM housekeeping jobs + 4 multi-branch
// jobs). Crons are UTC; the comment gives the IST intent.
export const JOB_SCHEDULES: readonly JobSchedule[] = [
  {
    key: 'appointment-reminders',
    path: '/api/jobs/appointment-reminders',
    cron: '*/15 * * * *',
    description: 'Every 15 min — 24h & 1h appointment reminders (handler gates the windows).',
  },
  {
    key: 'membership-expiry',
    path: '/api/jobs/membership-expiry',
    cron: '30 3 * * *',
    description: 'Daily 09:00 IST — membership expiry alerts (30/7/1 days).',
  },
  {
    key: 'birthday-emails',
    path: '/api/jobs/birthday-emails',
    cron: '30 2 * * *',
    description: 'Daily 08:00 IST — birthday offer emails.',
  },
  {
    key: 'membership-usage-nudges',
    path: '/api/jobs/membership-usage-nudges',
    cron: '30 4 * * *',
    description: 'Daily 10:00 IST — membership usage nudges.',
  },
  {
    key: 'lead-followups',
    path: '/api/jobs/lead-followups',
    cron: '30 5 * * *',
    description: 'Daily 11:00 IST — lead follow-up reminders.',
  },
  {
    key: 'daily-sales-report',
    path: '/api/jobs/daily-sales-report',
    cron: '0 17 * * *',
    description: 'Daily 22:30 IST — daily sales report.',
  },
  {
    key: 'weekly-report',
    path: '/api/jobs/weekly-report',
    cron: '30 2 * * 1',
    description: 'Monday 08:00 IST — weekly business report.',
  },
  {
    key: 'gems-expiry-reminder',
    path: '/api/jobs/gems-expiry-reminder',
    cron: '0 4 * * *',
    description: 'Daily 09:30 IST — gems expiry reminders.',
  },
  // ── Former pg_cron jobs (now QStash) ─────────────────────────────────────
  // The 6 entries below are the DB-maintenance jobs that were originally planned
  // as pg_cron. pg_cron was retired because the free-tier Neon compute scales to
  // zero after ~5 min idle, so late-night jobs would silently never fire. Running
  // them as QStash HTTP jobs wakes the compute so they run reliably at ₹0. The
  // crons below are the IDENTICAL UTC expressions originally specified.
  {
    key: 'nightly-sales-summary',
    path: '/api/jobs/nightly-sales-summary',
    cron: '0 18 * * *',
    description: 'Daily 23:30 IST — nightly sales summary (was pg_cron).',
  },
  {
    key: 'membership-auto-expire',
    path: '/api/jobs/membership-auto-expire',
    cron: '30 18 * * *',
    description: 'Daily 00:00 IST — membership auto-expire (was pg_cron).',
  },
  {
    key: 'offer-auto-expire',
    path: '/api/jobs/offer-auto-expire',
    cron: '35 18 * * *',
    description: 'Daily 00:05 IST — offer auto-expire (was pg_cron).',
  },
  {
    key: 'gems-auto-expire',
    path: '/api/jobs/gems-auto-expire',
    cron: '40 18 * * *',
    description: 'Daily 00:10 IST — gems auto-expire (was pg_cron).',
  },
  {
    key: 'session-cleanup',
    path: '/api/jobs/session-cleanup',
    cron: '0 21 * * 0',
    description: 'Sunday 02:30 IST — expired session cleanup (was pg_cron).',
  },
  {
    key: 'monthly-gst-summary',
    path: '/api/jobs/monthly-gst-summary',
    cron: '30 19 1 * *',
    // 19:30 UTC on the 1st is 01:00 IST on the 2nd; it still summarises the
    // previous IST month.
    description: 'Monthly 01:00 IST on the 2nd — previous month GST summary (was pg_cron).',
  },
  // ── Service-catalogue drift safety net ───────────────────────────────────
  // Runs after the nightly maintenance block so it observes a settled catalogue.
  // Read-only: it detects CMS ↔ public divergence and alerts, never repairs.
  {
    key: 'service-drift-reconcile',
    path: '/api/jobs/service-drift-reconcile',
    cron: '45 18 * * *',
    description: 'Daily 00:15 IST — CMS ↔ public service catalogue drift reconciliation.',
  },
  // ── Booking + CRM housekeeping ───────────────────────────────────────────
  // The closeout runs after the 21:00 close and BEFORE daily-sales-report
  // (22:30 IST) and nightly-sales-summary (23:30 IST), so both count the
  // bookings it closes. The KPI reconcile follows the nightly maintenance block.
  {
    key: 'pending-booking-closeout',
    path: '/api/jobs/pending-booking-closeout',
    cron: '30 16 * * *',
    description:
      'Daily 22:00 IST — close bookings still pending after their appointment (→ no_show).',
  },
  {
    key: 'customer-stats-reconcile',
    path: '/api/jobs/customer-stats-reconcile',
    cron: '50 18 * * *',
    description:
      'Daily 00:20 IST — recompute CRM visits / LTV / last visit from bookings + invoices.',
  },
  // ── Multi-branch ─────────────────────────────────────────────────────────
  {
    key: 'missing-manager-reminder',
    path: '/api/jobs/missing-manager-reminder',
    cron: '30 4 * * *',
    description:
      'Daily 10:00 IST — remind each Owner of their operational branches without a Manager (R1.9).',
  },
  // A role change queues this job itself (QStash-triggered) to confirm or
  // retry token revocation. The daily run is the sweep for anything a failed
  // enqueue left pending; one message a day keeps the QStash budget.
  {
    key: 'realtime-revocations',
    path: '/api/jobs/realtime-revocations',
    cron: '55 18 * * *',
    description: 'Daily 00:25 IST — sweep pending realtime token revocations (R2.6).',
  },
  // Daily, not monthly: a missed run catches up the next day, and a run on a
  // day with no ended month to close changes nothing (settlement.md).
  {
    key: 'settlement-close',
    path: '/api/jobs/settlement-close',
    cron: '0 19 * * *',
    description:
      'Daily 00:30 IST — close every ended IST month into cross-branch settlement statements (R10).',
  },
  // UTC hours 2–16 are 07:30–22:15 IST: the salon day, 60 runs. A held-up
  // booking outside it is still refused at its start and flagged then.
  {
    key: 'staff-overrun-check',
    path: '/api/jobs/staff-overrun-check',
    cron: '*/15 2-16 * * *',
    description:
      'Every 15 min, 07:30–22:15 IST — flag bookings held up because their person is still with another customer, and tell the branch (MS-08).',
  },
  {
    key: 'invoice-staff-roster',
    path: '/api/jobs/invoice-staff-roster',
    cron: '*/15 * * * *',
    description:
      'Every 15 min (and right after an access change) — send the invoice portal who may use it: branch Owners, Managers, chartered accountants and the Developer.',
    optIn: true,
  },
  {
    key: 'invoice-outbox',
    path: '/api/jobs/invoice-outbox',
    cron: '*/15 * * * *',
    description:
      'Every 15 min — publish issued-invoice snapshots that the push queued at checkout missed.',
    optIn: true,
  },
] as const

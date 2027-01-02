-- Lifecycle state machines, enforced for every writer.
--
-- Each status column below may only move along the pairs listed in
-- state_transition_allowed(). The same pairs are the tables in @rgss/business:
--   booking            BOOKING_STATUS_TRANSITIONS
--   membership_session MEMBERSHIP_SESSION_STATUS_TRANSITIONS (a session must
--                      start before it completes)
--   spa_membership     SPA_MEMBERSHIP_STATUS_TRANSITIONS
--   branch             BRANCH_STATUS_TRANSITIONS (shutdown is permanent)
--   lead               ALLOWED_LEAD_TRANSITIONS
--   waitlist           WAITLIST_STATUS_TRANSITIONS
--   leave              ALLOWED_LEAVE_TRANSITIONS (staff_time_off.approval_status)
-- packages/business/src/state/sql-parity.test.ts reads the VALUES list below
-- and fails when it and those tables differ.
--
-- Only changes are checked: an update that keeps the status (moving a booking
-- to another slot, editing a branch) passes. Inserts aren't checked, since a
-- booking may start as pending, confirmed, in_progress or completed. A refused
-- move raises check_violation with constraint <machine>_status_transition.
-- The writers already compare-and-set on the status they read, so a refusal
-- means a code path tried an illegal move. Existing rows are not rechecked.
-- Safe to run again (CREATE OR REPLACE, DROP TRIGGER IF EXISTS): it was tried
-- on Neon dev before its final migration number was settled.
CREATE OR REPLACE FUNCTION public.state_transition_allowed(machine text, from_state text, to_state text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM (VALUES
        ('booking', 'pending', 'confirmed'),
        ('booking', 'pending', 'rejected'),
        ('booking', 'pending', 'cancelled'),
        ('booking', 'pending', 'no_show'),
        ('booking', 'confirmed', 'in_progress'),
        ('booking', 'confirmed', 'completed'),
        ('booking', 'confirmed', 'cancelled'),
        ('booking', 'confirmed', 'no_show'),
        ('booking', 'in_progress', 'completed'),
        ('membership_session', 'pending', 'confirmed'),
        ('membership_session', 'pending', 'rejected'),
        ('membership_session', 'pending', 'cancelled'),
        ('membership_session', 'pending', 'no_show'),
        ('membership_session', 'confirmed', 'in_progress'),
        ('membership_session', 'confirmed', 'cancelled'),
        ('membership_session', 'confirmed', 'no_show'),
        ('membership_session', 'in_progress', 'completed'),
        ('spa_membership', 'active', 'expired'),
        ('spa_membership', 'active', 'cancelled'),
        ('branch', 'opens_soon', 'operational'),
        ('branch', 'opens_soon', 'temporarily_closed'),
        ('branch', 'opens_soon', 'shutdown'),
        ('branch', 'operational', 'temporarily_closed'),
        ('branch', 'operational', 'shutdown'),
        ('branch', 'temporarily_closed', 'operational'),
        ('branch', 'temporarily_closed', 'shutdown'),
        ('lead', 'new', 'contacted'),
        ('lead', 'new', 'lost'),
        ('lead', 'new', 'booked'),
        ('lead', 'contacted', 'follow_up'),
        ('lead', 'contacted', 'booked'),
        ('lead', 'contacted', 'lost'),
        ('lead', 'follow_up', 'booked'),
        ('lead', 'follow_up', 'lost'),
        ('lead', 'booked', 'won'),
        ('lead', 'booked', 'lost'),
        ('waitlist', 'waiting', 'notified'),
        ('waitlist', 'waiting', 'cancelled'),
        ('waitlist', 'waiting', 'expired'),
        ('waitlist', 'notified', 'booked'),
        ('waitlist', 'notified', 'cancelled'),
        ('waitlist', 'notified', 'expired'),
        ('leave', 'pending', 'approved'),
        ('leave', 'pending', 'rejected')
      ) AS allowed (machine, from_state, to_state)
     WHERE allowed.machine = $1
       AND allowed.from_state = $2
       AND allowed.to_state = $3
  )
$$;
--> statement-breakpoint
-- Trigger arguments: the machine name and the status column.
CREATE OR REPLACE FUNCTION public.refuse_illegal_state_transition()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  machine constant text := TG_ARGV[0];
  from_state constant text := to_jsonb(OLD) ->> TG_ARGV[1];
  to_state constant text := to_jsonb(NEW) ->> TG_ARGV[1];
BEGIN
  IF from_state IS DISTINCT FROM to_state
     AND NOT public.state_transition_allowed(machine, from_state, to_state) THEN
    RAISE EXCEPTION 'a % can''t move from % to %', replace(machine, '_', ' '), from_state, to_state
      USING ERRCODE = 'check_violation',
            CONSTRAINT = machine || '_status_transition',
            DETAIL = format('%s %s', TG_TABLE_NAME, to_jsonb(OLD) ->> 'id');
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS booking_status_transition ON public.booking;
--> statement-breakpoint
CREATE TRIGGER booking_status_transition
BEFORE UPDATE OF status ON public.booking
FOR EACH ROW WHEN (NOT coalesce(NEW.is_membership_session, false) AND OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION public.refuse_illegal_state_transition('booking', 'status');
--> statement-breakpoint
DROP TRIGGER IF EXISTS membership_session_status_transition ON public.booking;
--> statement-breakpoint
CREATE TRIGGER membership_session_status_transition
BEFORE UPDATE OF status ON public.booking
FOR EACH ROW WHEN (coalesce(NEW.is_membership_session, false) AND OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION public.refuse_illegal_state_transition('membership_session', 'status');
--> statement-breakpoint
DROP TRIGGER IF EXISTS spa_membership_status_transition ON public.spa_membership;
--> statement-breakpoint
CREATE TRIGGER spa_membership_status_transition
BEFORE UPDATE OF status ON public.spa_membership
FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION public.refuse_illegal_state_transition('spa_membership', 'status');
--> statement-breakpoint
DROP TRIGGER IF EXISTS branch_status_transition ON public.branch;
--> statement-breakpoint
CREATE TRIGGER branch_status_transition
BEFORE UPDATE OF status ON public.branch
FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION public.refuse_illegal_state_transition('branch', 'status');
--> statement-breakpoint
DROP TRIGGER IF EXISTS lead_status_transition ON public.lead;
--> statement-breakpoint
CREATE TRIGGER lead_status_transition
BEFORE UPDATE OF status ON public.lead
FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION public.refuse_illegal_state_transition('lead', 'status');
--> statement-breakpoint
DROP TRIGGER IF EXISTS waitlist_status_transition ON public.waitlist;
--> statement-breakpoint
CREATE TRIGGER waitlist_status_transition
BEFORE UPDATE OF status ON public.waitlist
FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION public.refuse_illegal_state_transition('waitlist', 'status');
--> statement-breakpoint
DROP TRIGGER IF EXISTS leave_status_transition ON public.staff_time_off;
--> statement-breakpoint
CREATE TRIGGER leave_status_transition
BEFORE UPDATE OF approval_status ON public.staff_time_off
FOR EACH ROW WHEN (OLD.approval_status IS DISTINCT FROM NEW.approval_status)
EXECUTE FUNCTION public.refuse_illegal_state_transition('leave', 'approval_status');

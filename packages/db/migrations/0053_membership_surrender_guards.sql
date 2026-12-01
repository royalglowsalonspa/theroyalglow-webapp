-- Membership refunds (finance-platform FD-9). A membership's price and minutes
-- stay as sold (0022), so a credit note on its purchase invoice gives back
-- money only with the minutes that money bought: the credited share of the
-- invoice, in minutes, rounded up, from the minutes still free (neither used,
-- held for a session nor surrendered before). The database refuses any other
-- amount, and a refund whose minutes aren't free; when nothing is left the
-- membership is cancelled. Settlement keeps valuing a delivered minute at the
-- price paid over the minutes sold, which a refund leaves unchanged.

-- 1. The minutes the credit notes on a membership's purchase invoice still have
--    to take out of it: the share of the invoice they credited in total, in
--    minutes rounded up, less what was taken already. Counting the total
--    keeps rounding to at most one minute over any number of refunds.
CREATE OR REPLACE FUNCTION membership_surrender_due(membership text)
RETURNS bigint
LANGUAGE sql
STABLE
AS $$
  SELECT coalesce((
    SELECT least(m.total_hours_minutes::bigint,
             (c.credited * m.total_hours_minutes + i.total_amount_paise - 1) / i.total_amount_paise)
           - m.surrendered_minutes
      FROM spa_membership m
      JOIN invoice i ON i.id = m.invoice_id
      CROSS JOIN LATERAL (SELECT coalesce(sum(cn.amount_paise), 0)::bigint AS credited
                            FROM credit_note cn WHERE cn.invoice_id = m.invoice_id) c
     WHERE m.id = membership AND i.total_amount_paise > 0), 0)
$$;--> statement-breakpoint

-- 2. A surrender names the membership its credit note's invoice sold, takes the
--    credit note's amount and exactly the minutes due, and only minutes still
--    free. The membership row is locked, so holds and surrenders take turns.
CREATE OR REPLACE FUNCTION membership_surrender_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  m spa_membership%ROWTYPE;
  note credit_note%ROWTYPE;
  due bigint;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    IF TG_OP = 'DELETE' AND ledger_fixture() THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'membership surrenders never change'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'membership_surrender_fixed';
  END IF;
  SELECT * INTO note FROM credit_note WHERE id = NEW.credit_note_id;
  SELECT * INTO m FROM spa_membership WHERE id = NEW.spa_membership_id FOR UPDATE;
  IF m.id IS NULL OR note.id IS NULL OR m.invoice_id IS DISTINCT FROM note.invoice_id
     OR NEW.amount_paise <> note.amount_paise THEN
    RAISE EXCEPTION 'a membership surrender takes the minutes of a credit note on that membership''s purchase'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'membership_surrender_target';
  END IF;
  due := membership_surrender_due(m.id);
  IF NEW.minutes <> due THEN
    RAISE EXCEPTION 'credit note % takes % minutes out of membership %, not %',
      note.credit_note_number, due, m.membership_number, NEW.minutes
      USING ERRCODE = 'check_violation', CONSTRAINT = 'membership_surrender_amount';
  END IF;
  IF due > m.total_hours_minutes - m.used_hours_minutes - m.reserved_minutes - m.surrendered_minutes THEN
    RAISE EXCEPTION 'membership % has % minutes free; credit note % needs %',
      m.membership_number,
      m.total_hours_minutes - m.used_hours_minutes - m.reserved_minutes - m.surrendered_minutes,
      note.credit_note_number, due
      USING ERRCODE = 'check_violation', CONSTRAINT = 'membership_minutes_in_use';
  END IF;
  NEW.created_at := now();
  RETURN NEW;
END
$$;--> statement-breakpoint
DROP TRIGGER IF EXISTS membership_surrender_guard ON membership_surrender;--> statement-breakpoint
CREATE TRIGGER membership_surrender_guard
  BEFORE INSERT OR UPDATE OR DELETE ON membership_surrender
  FOR EACH ROW EXECUTE FUNCTION membership_surrender_guard();--> statement-breakpoint

-- 3. The membership's surrendered total follows its surrenders; one with
--    nothing left (every minute used or surrendered, none held) is cancelled.
CREATE OR REPLACE FUNCTION membership_surrender_apply()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE spa_membership
     SET surrendered_minutes = surrendered_minutes + NEW.minutes,
         status = CASE
           WHEN status = 'active' AND reserved_minutes = 0
                AND used_hours_minutes + surrendered_minutes + NEW.minutes = total_hours_minutes
             THEN 'cancelled'::spa_membership_status
           ELSE status END,
         updated_at = now()
   WHERE id = NEW.spa_membership_id;
  RETURN NULL;
END
$$;--> statement-breakpoint
DROP TRIGGER IF EXISTS membership_surrender_apply ON membership_surrender;--> statement-breakpoint
CREATE TRIGGER membership_surrender_apply
  AFTER INSERT ON membership_surrender
  FOR EACH ROW EXECUTE FUNCTION membership_surrender_apply();--> statement-breakpoint

-- 4. At commit, a membership's surrendered total equals its surrenders,
--    whatever wrote it. Test fixtures may set it directly.
CREATE OR REPLACE FUNCTION membership_surrender_balanced_check()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  target text;
  m spa_membership%ROWTYPE;
  given bigint;
BEGIN
  IF ledger_fixture() THEN
    RETURN NULL;
  END IF;
  -- Separate assignments: each names only the fields its table's row has.
  IF TG_TABLE_NAME = 'spa_membership' THEN
    target := NEW.id;
  ELSE
    target := NEW.spa_membership_id;
  END IF;
  SELECT * INTO m FROM spa_membership WHERE id = target;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT coalesce(sum(minutes), 0) INTO given FROM membership_surrender
   WHERE spa_membership_id = target;
  IF m.surrendered_minutes <> given THEN
    RAISE EXCEPTION 'membership % shows % surrendered minutes; its credit notes took %',
      m.membership_number, m.surrendered_minutes, given
      USING ERRCODE = 'check_violation', CONSTRAINT = 'membership_surrender_balanced';
  END IF;
  RETURN NULL;
END
$$;--> statement-breakpoint
DROP TRIGGER IF EXISTS membership_surrender_balanced_row ON membership_surrender;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER membership_surrender_balanced_row
  AFTER INSERT ON membership_surrender
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION membership_surrender_balanced_check();--> statement-breakpoint
DROP TRIGGER IF EXISTS membership_surrender_balanced_membership ON spa_membership;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER membership_surrender_balanced_membership
  AFTER INSERT OR UPDATE OF surrendered_minutes ON spa_membership
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION membership_surrender_balanced_check();--> statement-breakpoint

-- 5. A credit note on a membership purchase surrenders its minutes in its own
--    transaction: at commit, its membership has taken all the minutes due.
CREATE OR REPLACE FUNCTION credit_note_membership_surrendered_check()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  m spa_membership%ROWTYPE;
BEGIN
  IF ledger_fixture() THEN
    RETURN NULL;
  END IF;
  SELECT * INTO m FROM spa_membership WHERE invoice_id = NEW.invoice_id;
  IF FOUND AND membership_surrender_due(m.id) <> 0 THEN
    RAISE EXCEPTION 'credit note % must take its minutes out of membership %',
      NEW.credit_note_number, m.membership_number
      USING ERRCODE = 'check_violation', CONSTRAINT = 'membership_surrender_missing';
  END IF;
  RETURN NULL;
END
$$;--> statement-breakpoint
DROP TRIGGER IF EXISTS credit_note_membership_surrendered ON credit_note;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER credit_note_membership_surrendered
  AFTER INSERT ON credit_note
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION credit_note_membership_surrendered_check();

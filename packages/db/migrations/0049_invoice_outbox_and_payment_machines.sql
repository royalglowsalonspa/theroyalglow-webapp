-- Explicit state machines for an invoice's payment and its hand-off to the
-- invoice portal (finance-platform design SM-9, SM-14). A test fixture that
-- must build another state sets rgss.ledger_fixture to 'on' in the same
-- transaction.
--
-- SM-14 invoice payment: pending → paid, once. A paid invoice stays paid and
-- keeps its payment facts once issued: a refund is a credit note (0047/0048),
-- never an edited invoice. 'refunded' is never entered.
CREATE OR REPLACE FUNCTION invoice_payment_forward() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('rgss.ledger_fixture', true) = 'on' THEN
    RETURN NEW;
  END IF;
  IF NEW.payment_status IS DISTINCT FROM OLD.payment_status
    AND NOT (OLD.payment_status::text = 'pending' AND NEW.payment_status::text = 'paid') THEN
    RAISE EXCEPTION 'Invoice % is paid once; a refund is a credit note.', OLD.invoice_number
      USING ERRCODE = 'check_violation', CONSTRAINT = 'invoice_payment_forward';
  END IF;
  IF OLD.payment_status::text = 'paid' AND OLD.tax_point_at IS NOT NULL
    AND (NEW.payment_method, NEW.payment_reference, NEW.paid_at)
      IS DISTINCT FROM (OLD.payment_method, OLD.payment_reference, OLD.paid_at) THEN
    RAISE EXCEPTION 'Invoice % is issued and paid; its payment facts can''t change.', OLD.invoice_number
      USING ERRCODE = 'check_violation', CONSTRAINT = 'invoice_payment_forward';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER invoice_payment_forward
  BEFORE UPDATE OF payment_status, payment_method, payment_reference, paid_at ON invoice
  FOR EACH ROW EXECUTE FUNCTION invoice_payment_forward();
--> statement-breakpoint
-- SM-9 issue outbox: pending (no lease) → leased → published | failed | pending
-- (retry); an expired lease is claimed again. Derived from the columns:
--   published: published_at set        failed: failed_at set
--   leased:    lease_token set          pending: none of them
ALTER TABLE invoice_issue_outbox ADD CONSTRAINT invoice_issue_outbox_state_check CHECK (
  attempts >= 0
  AND (published_at IS NULL OR failed_at IS NULL)
  AND (lease_token IS NULL OR (published_at IS NULL AND failed_at IS NULL AND attempts >= 1))
  AND (published_at IS NULL OR event_body IS NOT NULL)
);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION invoice_issue_outbox_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('rgss.ledger_fixture', true) = 'on' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'The issue record of invoice % is kept.', OLD.invoice_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'invoice_issue_outbox_transition';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.lease_token IS NOT NULL OR NEW.attempts <> 0 OR NEW.event_body IS NOT NULL
      OR NEW.published_at IS NOT NULL OR NEW.failed_at IS NOT NULL THEN
      RAISE EXCEPTION 'An invoice''s issue record starts pending, with no attempt.'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'invoice_issue_outbox_transition';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW IS NOT DISTINCT FROM OLD THEN
    RETURN NEW;
  END IF;
  IF OLD.published_at IS NOT NULL OR OLD.failed_at IS NOT NULL
    OR NEW.invoice_id IS DISTINCT FROM OLD.invoice_id
    OR NEW.snapshot IS DISTINCT FROM OLD.snapshot
    OR NEW.captured_at IS DISTINCT FROM OLD.captured_at
    OR NEW.attempts < OLD.attempts
    OR (OLD.event_body IS NOT NULL AND NEW.event_body IS DISTINCT FROM OLD.event_body) THEN
    RAISE EXCEPTION 'Invoice % was published or failed, or its issue record changed.', OLD.invoice_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'invoice_issue_outbox_transition';
  END IF;
  IF NEW.lease_token IS NOT NULL AND NEW.lease_token IS DISTINCT FROM OLD.lease_token THEN
    -- Claim: a pending record, or a lease that has run out; one more attempt.
    IF NEW.attempts <> OLD.attempts + 1 OR OLD.ready_at > now()
      OR NEW.event_body IS DISTINCT FROM OLD.event_body THEN
      RAISE EXCEPTION 'Invoice % can only be claimed when due, one attempt at a time.', OLD.invoice_id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'invoice_issue_outbox_transition';
    END IF;
  ELSIF NEW.lease_token IS NOT NULL THEN
    -- Same lease: only the first wire body is pinned.
    IF NEW.attempts <> OLD.attempts OR OLD.event_body IS NOT NULL OR NEW.event_body IS NULL
      OR NEW.ready_at IS DISTINCT FROM OLD.ready_at THEN
      RAISE EXCEPTION 'Invoice % keeps its lease; only its first body is saved.', OLD.invoice_id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'invoice_issue_outbox_transition';
    END IF;
  ELSIF OLD.lease_token IS NOT NULL THEN
    -- Finish: published, failed, or back to pending for a retry.
    IF NEW.attempts <> OLD.attempts
      OR (NEW.published_at IS NULL AND NEW.failed_at IS NULL AND NEW.ready_at <= now()) THEN
      RAISE EXCEPTION 'Invoice % finishes its attempt as published, failed or a later retry.', OLD.invoice_id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'invoice_issue_outbox_transition';
    END IF;
  ELSE
    -- Pending with no lease: nothing to change.
    RAISE EXCEPTION 'Invoice % is pending; it is claimed before anything else changes.', OLD.invoice_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'invoice_issue_outbox_transition';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER invoice_issue_outbox_transition
  BEFORE INSERT OR UPDATE OR DELETE ON invoice_issue_outbox
  FOR EACH ROW EXECUTE FUNCTION invoice_issue_outbox_transition();

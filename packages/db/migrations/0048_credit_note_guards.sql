-- Credit notes (finance-platform design SM-4): issued once and never changed,
-- numbered in order per branch and financial year, and never crediting an
-- invoice line beyond what it charged. A fixture that must break these rules
-- sets rgss.ledger_fixture to 'on' in the same transaction.
CREATE OR REPLACE FUNCTION credit_note_fixed() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('rgss.ledger_fixture', true) = 'on' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  RAISE EXCEPTION 'An issued credit note never changes (%).', TG_TABLE_NAME
    USING ERRCODE = 'check_violation', CONSTRAINT = TG_TABLE_NAME || '_fixed';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER credit_note_fixed BEFORE UPDATE OR DELETE ON credit_note
  FOR EACH ROW EXECUTE FUNCTION credit_note_fixed();
--> statement-breakpoint
CREATE TRIGGER credit_note_item_fixed BEFORE UPDATE OR DELETE ON credit_note_item
  FOR EACH ROW EXECUTE FUNCTION credit_note_fixed();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION credit_note_sequence_forward() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('rgss.ledger_fixture', true) = 'on' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP = 'INSERT' AND NEW.last_number = 1 THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.branch_id = OLD.branch_id
    AND NEW.financial_year = OLD.financial_year AND NEW.last_number = OLD.last_number + 1 THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Credit note numbers start at 1 and only move to the next number.'
    USING ERRCODE = 'check_violation', CONSTRAINT = 'credit_note_sequence_forward';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER credit_note_sequence_forward
  BEFORE INSERT OR UPDATE OR DELETE ON credit_note_sequence
  FOR EACH ROW EXECUTE FUNCTION credit_note_sequence_forward();
--> statement-breakpoint
-- now() is the transaction's start, so lines can't be added to an earlier note.
CREATE OR REPLACE FUNCTION credit_note_item_with_its_note() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('rgss.ledger_fixture', true) = 'on' THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM credit_note WHERE id = NEW.credit_note_id AND created_at = now()) THEN
    RAISE EXCEPTION 'Credit note lines are written in the same transaction as their credit note.'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'credit_note_item_with_its_note';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER credit_note_item_with_its_note BEFORE INSERT ON credit_note_item
  FOR EACH ROW EXECUTE FUNCTION credit_note_item_with_its_note();
--> statement-breakpoint
-- Checked at commit, once the lines are written. Locking the invoice first
-- makes concurrent credit notes of one invoice check one after the other.
CREATE OR REPLACE FUNCTION credit_note_document_check() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  inv record;
  branch_prefix text;
  start_year integer;
  totals record;
BEGIN
  IF current_setting('rgss.ledger_fixture', true) = 'on' THEN
    RETURN NULL;
  END IF;
  SELECT i.* INTO inv FROM invoice i
  WHERE i.id = NEW.invoice_id AND i.branch_id = NEW.branch_id
  FOR UPDATE;
  IF NOT FOUND OR inv.payment_status::text <> 'paid'
    OR inv.invoice_type::text NOT IN ('service', 'membership_purchase')
    OR inv.tax_point_at IS NULL OR NEW.tax_point_at < inv.tax_point_at
    OR inv.customer_id IS DISTINCT FROM NEW.customer_id
    OR inv.tax_review_status IS DISTINCT FROM NEW.tax_review_status
    OR inv.issuer_name IS DISTINCT FROM NEW.issuer_name
    OR inv.issuer_legal_name IS DISTINCT FROM NEW.issuer_legal_name
    OR inv.issuer_gstin IS DISTINCT FROM NEW.issuer_gstin
    OR inv.issuer_address IS DISTINCT FROM NEW.issuer_address
    OR inv.issuer_state IS DISTINCT FROM NEW.issuer_state THEN
    RAISE EXCEPTION 'A credit note credits a paid invoice and copies its customer, issuer and tax review.'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'credit_note_matches_invoice';
  END IF;
  SELECT b.invoice_prefix INTO branch_prefix FROM branch b WHERE b.id = NEW.branch_id;
  start_year := extract(year FROM NEW.tax_point_at AT TIME ZONE 'Asia/Kolkata')::integer
    - CASE WHEN extract(month FROM NEW.tax_point_at AT TIME ZONE 'Asia/Kolkata') < 4 THEN 1 ELSE 0 END;
  IF NEW.financial_year <> lpad((start_year % 100)::text, 2, '0') || lpad(((start_year + 1) % 100)::text, 2, '0')
    OR branch_prefix IS NULL
    OR NEW.credit_note_number <> branch_prefix || '/CN' || NEW.financial_year || '/'
      || lpad(NEW.sequence_number::text, greatest(4, length(NEW.sequence_number::text)), '0')
    OR NEW.sequence_number > COALESCE((SELECT s.last_number FROM credit_note_sequence s
      WHERE s.branch_id = NEW.branch_id AND s.financial_year = NEW.financial_year), 0) THEN
    RAISE EXCEPTION 'A credit note is numbered from its branch''s series for the year of its tax point.'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'credit_note_numbered';
  END IF;
  SELECT count(*) AS lines, COALESCE(sum(amount_paise), 0) AS amount,
    COALESCE(sum(taxable_value_paise), 0) AS taxable,
    COALESCE(sum(cgst_paise), 0) AS cgst, COALESCE(sum(sgst_paise), 0) AS sgst
  INTO totals FROM credit_note_item WHERE credit_note_id = NEW.id;
  IF totals.lines = 0 OR totals.amount <> NEW.amount_paise
    OR totals.taxable <> NEW.taxable_value_paise
    OR totals.cgst <> NEW.cgst_paise OR totals.sgst <> NEW.sgst_paise THEN
    RAISE EXCEPTION 'A credit note''s totals are the sums of its lines.'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'credit_note_totals';
  END IF;
  IF EXISTS (
    WITH invoice_line AS (
      SELECT li.id, row_number() OVER (ORDER BY li.display_order, li.id) AS line_number,
        li.rate_bps, li.sac_code, li.tax_version_id, li.taxable_value_paise, li.tax_paise,
        li.cgst_paise, li.sgst_paise
      FROM invoice_item li WHERE li.invoice_id = NEW.invoice_id
    ), credited AS (
      SELECT ci.invoice_item_id, sum(ci.amount_paise) AS amount,
        sum(ci.taxable_value_paise) AS taxable, sum(ci.cgst_paise) AS cgst,
        sum(ci.sgst_paise) AS sgst
      FROM credit_note_item ci JOIN credit_note cn ON cn.id = ci.credit_note_id
      WHERE cn.invoice_id = NEW.invoice_id
      GROUP BY ci.invoice_item_id
    )
    SELECT 1 FROM credit_note_item ci
    LEFT JOIN invoice_line il ON il.id = ci.invoice_item_id
    LEFT JOIN credited c ON c.invoice_item_id = ci.invoice_item_id
    WHERE ci.credit_note_id = NEW.id AND (
      il.id IS NULL OR il.line_number <> ci.line_number
      OR il.rate_bps IS DISTINCT FROM ci.rate_bps OR il.sac_code IS DISTINCT FROM ci.sac_code
      OR il.tax_version_id IS DISTINCT FROM ci.tax_version_id
      OR il.taxable_value_paise IS NULL OR il.tax_paise IS NULL
      OR il.cgst_paise IS NULL OR il.sgst_paise IS NULL
      OR c.amount > il.taxable_value_paise + il.tax_paise
      OR c.taxable > il.taxable_value_paise
      OR c.cgst > il.cgst_paise OR c.sgst > il.sgst_paise)
  ) THEN
    RAISE EXCEPTION 'A credit note credits its invoice''s lines at their rates, never more than a line charged.'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'credit_note_within_invoice';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER credit_note_document_check AFTER INSERT ON credit_note
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION credit_note_document_check();

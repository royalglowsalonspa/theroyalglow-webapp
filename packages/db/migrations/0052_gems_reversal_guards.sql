-- Gems reversal on credit notes (finance-platform FD-4). A credit note reduces
-- what its invoice charged, so the invoice's gems batch keeps only what the
-- invoice earns net of every credit note on it (1 gem per ₹100, floor). The
-- difference is taken back from the batch's unspent gems, never from gems
-- already spent; if spent gems come back later (their free service didn't
-- happen), what is still owed is taken back then. Types are compared as text:
-- 'reversed' was added in this migration run (0051) and can't be used as an
-- enum literal before it commits.

-- 1. A batch's unspent gems: what it earned, less what active redemptions took
--    from it, less what of it has expired or been reversed (both negative).
CREATE OR REPLACE FUNCTION loyalty_batch_unspent(batch text)
RETURNS bigint
LANGUAGE sql
STABLE
AS $$
  SELECT e.gems_amount::bigint
         - coalesce((SELECT sum(a.gems) FROM loyalty_allocation a
                      WHERE a.batch_id = e.id AND a.released_at IS NULL), 0)
         + coalesce((SELECT sum(x.gems_amount) FROM loyalty_transaction x
                      WHERE x.batch_id = e.id AND x.type::text IN ('expired', 'reversed')), 0)
    FROM loyalty_transaction e
   WHERE e.id = batch
$$;--> statement-breakpoint

-- 2. What the credit notes on a batch's invoice still have to take back from
--    it: the batch keeps what the invoice earns net of them, so the rest less
--    what was reversed already, never more than it has unspent. Zero for a
--    batch without an invoice or whose invoice has no credit note, whatever
--    its amount, so older batches are never touched.
CREATE OR REPLACE FUNCTION loyalty_reversal_due(batch text)
RETURNS bigint
LANGUAGE sql
STABLE
AS $$
  SELECT coalesce((
    SELECT greatest(0, least(
             e.gems_amount::bigint
               - least(e.gems_amount::bigint,
                       greatest(0, i.total_amount_paise::bigint - c.credited) / 10000)
               + coalesce(r.reversed, 0),
             loyalty_batch_unspent(e.id)))
      FROM loyalty_transaction e
      JOIN invoice i ON i.id = e.invoice_id
      CROSS JOIN LATERAL (SELECT sum(cn.amount_paise)::bigint AS credited FROM credit_note cn
                           WHERE cn.invoice_id = e.invoice_id) c
      LEFT JOIN LATERAL (SELECT sum(x.gems_amount)::bigint AS reversed FROM loyalty_transaction x
                          WHERE x.batch_id = e.id AND x.type::text = 'reversed') r ON true
     WHERE e.id = batch AND e.type::text = 'earned' AND c.credited > 0), 0)
$$;--> statement-breakpoint

-- 3. A reversal names an earned batch of its credit note's invoice, in the
--    same account, and takes back exactly what is due: no more (never spent
--    gems), no less (the rule, whoever writes it). It is recorded at the
--    batch's branch, against the invoice. Reversals and the batch's other
--    movements take turns on the batch's row.
CREATE OR REPLACE FUNCTION loyalty_reversal_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  batch loyalty_transaction%ROWTYPE;
  note credit_note%ROWTYPE;
  due bigint;
BEGIN
  SELECT * INTO batch FROM loyalty_transaction t WHERE t.id = NEW.batch_id FOR NO KEY UPDATE;
  SELECT * INTO note FROM credit_note c WHERE c.id = NEW.credit_note_id;
  IF batch.id IS NULL OR note.id IS NULL OR batch.type::text <> 'earned'
     OR batch.loyalty_account_id <> NEW.loyalty_account_id
     OR batch.invoice_id IS DISTINCT FROM note.invoice_id THEN
    RAISE EXCEPTION 'a gems reversal takes back earned gems of its credit note''s invoice, in its own account'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'loyalty_reversal_batch';
  END IF;
  due := loyalty_reversal_due(batch.id);
  IF -NEW.gems_amount <> due THEN
    RAISE EXCEPTION 'credit note % takes back % gems from batch % now, not %',
      note.credit_note_number, due, batch.id, -NEW.gems_amount
      USING ERRCODE = 'check_violation', CONSTRAINT = 'loyalty_reversal_amount';
  END IF;
  NEW.branch_id := batch.branch_id;
  NEW.invoice_id := batch.invoice_id;
  RETURN NEW;
END
$$;--> statement-breakpoint
DROP TRIGGER IF EXISTS loyalty_reversal_guard ON loyalty_transaction;--> statement-breakpoint
CREATE TRIGGER loyalty_reversal_guard
  BEFORE INSERT ON loyalty_transaction
  FOR EACH ROW
  WHEN (NEW.type::text = 'reversed')
  EXECUTE FUNCTION loyalty_reversal_guard();--> statement-breakpoint

-- 4. A reversal is final: it is never changed or deleted (outside fixtures).
CREATE OR REPLACE FUNCTION loyalty_reversal_fixed()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF ledger_fixture() THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  RAISE EXCEPTION 'gems reversal % never changes', OLD.id
    USING ERRCODE = 'check_violation', CONSTRAINT = 'loyalty_reversal_fixed';
END
$$;--> statement-breakpoint
DROP TRIGGER IF EXISTS loyalty_reversal_fixed ON loyalty_transaction;--> statement-breakpoint
CREATE TRIGGER loyalty_reversal_fixed
  BEFORE UPDATE OR DELETE ON loyalty_transaction
  FOR EACH ROW
  WHEN (OLD.type::text = 'reversed')
  EXECUTE FUNCTION loyalty_reversal_fixed();--> statement-breakpoint

-- 5. Nothing owed is left behind: at commit, a new credit note's invoice
--    batches, and the batches of allocations given back, owe no reversal.
--    The credit note's transaction and the gems-return statements take it.
CREATE OR REPLACE FUNCTION loyalty_reversals_taken_check()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  owing text;
BEGIN
  IF ledger_fixture() THEN
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME = 'credit_note' THEN
    SELECT e.id INTO owing FROM loyalty_transaction e
     WHERE e.invoice_id = NEW.invoice_id AND e.type::text = 'earned'
       AND loyalty_reversal_due(e.id) > 0
     LIMIT 1;
  ELSIF loyalty_reversal_due(NEW.batch_id) > 0 THEN
    owing := NEW.batch_id;
  END IF;
  IF owing IS NOT NULL THEN
    RAISE EXCEPTION 'gems batch % still holds unspent gems its invoice no longer earns', owing
      USING ERRCODE = 'check_violation', CONSTRAINT = 'loyalty_reversal_due';
  END IF;
  RETURN NULL;
END
$$;--> statement-breakpoint
DROP TRIGGER IF EXISTS credit_note_gems_reversed ON credit_note;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER credit_note_gems_reversed
  AFTER INSERT ON credit_note
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION loyalty_reversals_taken_check();--> statement-breakpoint
DROP TRIGGER IF EXISTS loyalty_allocation_reversed ON loyalty_allocation;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER loyalty_allocation_reversed
  AFTER UPDATE OF released_at ON loyalty_allocation
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION loyalty_reversals_taken_check();

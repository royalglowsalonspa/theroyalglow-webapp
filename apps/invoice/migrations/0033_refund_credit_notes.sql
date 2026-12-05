-- Refunds end to end (finance-platform design SM-3 and SM-5): an approved
-- refund asks Admin for a credit note; the portal keeps the issued credit
-- note exactly as Admin returned it, then records how the money went back.
-- Triggers refuse any transition the machines in src/state-machines.ts don't
-- list. Fixtures bypass them only through invoice_state_fixture (0032).

CREATE TABLE issued_credit_note (
  id TEXT PRIMARY KEY NOT NULL,
  credit_note_number TEXT NOT NULL UNIQUE
    CHECK (length(credit_note_number) BETWEEN 1 AND 16),
  branch_id TEXT NOT NULL REFERENCES invoice_access_branch(branch_id),
  invoice_id TEXT NOT NULL REFERENCES issued_invoice(id),
  refund_request_id TEXT NOT NULL UNIQUE REFERENCES invoice_refund_request(id),
  issued_at TEXT NOT NULL,
  financial_year TEXT NOT NULL CHECK (financial_year GLOB '[0-9][0-9][0-9][0-9]'),
  reason TEXT NOT NULL CHECK (reason IN ('deficient_service', 'excess_charged')),
  tax_review_status TEXT NOT NULL CHECK (tax_review_status IN ('provisional', 'reviewed')),
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  taxable_value_paise INTEGER NOT NULL CHECK (taxable_value_paise >= 0),
  cgst_paise INTEGER NOT NULL CHECK (cgst_paise >= 0),
  sgst_paise INTEGER NOT NULL CHECK (sgst_paise >= 0),
  gst_paise INTEGER NOT NULL CHECK (gst_paise = cgst_paise + sgst_paise),
  snapshot_key TEXT NOT NULL UNIQUE,
  snapshot_hash TEXT NOT NULL CHECK (length(snapshot_hash) = 64),
  received_at INTEGER NOT NULL CHECK (received_at >= 0),
  CHECK (amount_paise = taxable_value_paise + gst_paise)
) STRICT;
CREATE INDEX issued_credit_note_branch_period ON issued_credit_note (branch_id, issued_at);
CREATE INDEX issued_credit_note_invoice ON issued_credit_note (invoice_id);

CREATE TABLE credit_note_line_fact (
  credit_note_id TEXT NOT NULL REFERENCES issued_credit_note(id),
  line_number INTEGER NOT NULL CHECK (line_number BETWEEN 1 AND 60),
  description TEXT NOT NULL,
  sac_code TEXT,
  rate_bps INTEGER NOT NULL CHECK (rate_bps BETWEEN 0 AND 2800),
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  taxable_value_paise INTEGER NOT NULL CHECK (taxable_value_paise >= 0),
  cgst_paise INTEGER NOT NULL CHECK (cgst_paise >= 0),
  sgst_paise INTEGER NOT NULL CHECK (sgst_paise >= 0),
  CHECK (amount_paise = taxable_value_paise + cgst_paise + sgst_paise),
  PRIMARY KEY (credit_note_id, line_number)
) STRICT;

-- A credit note is emailed through the invoice email machine (SM-1), as its
-- own document: operation 'credit-note:<id>' on the credit note's invoice.
-- No REFERENCES, for the same export-order reason as credit_note_id below;
-- the trigger after the tables ties the operation to its credit note.
ALTER TABLE invoice_delivery ADD COLUMN credit_note_id TEXT;
CREATE INDEX invoice_delivery_credit_note ON invoice_delivery (credit_note_id)
  WHERE credit_note_id IS NOT NULL;

CREATE TABLE invoice_credit_note_command (
  request_id TEXT PRIMARY KEY NOT NULL REFERENCES invoice_refund_request(id),
  state TEXT NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued', 'sending', 'retry', 'issued', 'refused', 'failed')),
  body TEXT NOT NULL CHECK (json_valid(body) AND length(body) <= 8192),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  due_at INTEGER NOT NULL CHECK (due_at >= 0),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  first_attempt_at INTEGER,
  last_status INTEGER,
  failure TEXT CHECK (failure IS NULL OR length(failure) BETWEEN 1 AND 300),
  finished_at INTEGER
) STRICT;
CREATE INDEX invoice_credit_note_command_due ON invoice_credit_note_command (state, due_at);

ALTER TABLE invoice_refund_request ADD COLUMN state TEXT NOT NULL DEFAULT 'requested'
  CHECK (state IN ('requested', 'approved', 'rejected', 'withdrawn', 'credit_note_pending',
    'credit_note_issued', 'credit_note_refused', 'paid_out'));
ALTER TABLE invoice_refund_request ADD COLUMN credit_reason TEXT
  CHECK (credit_reason IN ('deficient_service', 'excess_charged'));
-- No REFERENCES: issued_credit_note already references the request, and a
-- second, circular foreign key would stop a D1 export from restoring (the
-- export writes each table's rows right after creating it). The state trigger
-- below ties the two together instead.
ALTER TABLE invoice_refund_request ADD COLUMN credit_note_id TEXT;
ALTER TABLE invoice_refund_request ADD COLUMN refused_code TEXT
  CHECK (refused_code IS NULL OR length(refused_code) BETWEEN 1 AND 40);
ALTER TABLE invoice_refund_request ADD COLUMN refused_message TEXT
  CHECK (refused_message IS NULL OR length(refused_message) BETWEEN 1 AND 300);
ALTER TABLE invoice_refund_request ADD COLUMN withdrawn_by TEXT;
ALTER TABLE invoice_refund_request ADD COLUMN withdrawn_at TEXT;
ALTER TABLE invoice_refund_request ADD COLUMN paid_out_method TEXT
  CHECK (paid_out_method IN ('cash', 'upi', 'card', 'online', 'bank_transfer'));
ALTER TABLE invoice_refund_request ADD COLUMN paid_out_reference TEXT
  CHECK (paid_out_reference IS NULL OR length(paid_out_reference) BETWEEN 4 AND 80);
ALTER TABLE invoice_refund_request ADD COLUMN paid_out_on TEXT
  CHECK (paid_out_on IS NULL OR date(paid_out_on, '+0 days') IS paid_out_on);
ALTER TABLE invoice_refund_request ADD COLUMN paid_out_by TEXT;
ALTER TABLE invoice_refund_request ADD COLUMN paid_out_at TEXT;

DROP TRIGGER invoice_refund_request_created_open;
DROP TRIGGER invoice_refund_request_decided_once;

UPDATE invoice_refund_request SET state = CASE decision
  WHEN 'approved' THEN 'approved' WHEN 'rejected' THEN 'rejected' ELSE 'requested' END;

CREATE INDEX invoice_refund_request_state ON invoice_refund_request (state, requested_at);

-- SM-3 refund request ----------------------------------------------------

CREATE TRIGGER invoice_refund_request_created_open
BEFORE INSERT ON invoice_refund_request
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT EXISTS (SELECT 1 FROM invoice_refund_request WHERE id = NEW.id)
  AND (NEW.state IS NOT 'requested' OR NEW.decision IS NOT NULL OR NEW.credit_reason IS NOT NULL
    OR NEW.credit_note_id IS NOT NULL OR NEW.refused_code IS NOT NULL
    OR NEW.withdrawn_at IS NOT NULL OR NEW.paid_out_at IS NOT NULL
    OR NEW.amount_paise + (SELECT COALESCE(SUM(r.amount_paise), 0) FROM invoice_refund_request AS r
      WHERE r.invoice_id = NEW.invoice_id
        AND r.state NOT IN ('rejected', 'withdrawn', 'credit_note_refused'))
      > (SELECT i.total_paise FROM issued_invoice AS i WHERE i.id = NEW.invoice_id))
BEGIN
  SELECT RAISE(ABORT, 'state_machine: a refund request starts undecided, within the invoice total');
END;

CREATE TRIGGER invoice_refund_request_transition
BEFORE UPDATE OF state ON invoice_refund_request
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NEW.state IS NOT OLD.state
  AND NOT (
    (OLD.state = 'requested' AND NEW.state IN ('approved', 'rejected', 'withdrawn'))
    OR (OLD.state = 'approved' AND NEW.state = 'credit_note_pending')
    OR (OLD.state = 'credit_note_pending' AND NEW.state IN ('credit_note_issued', 'credit_note_refused'))
    OR (OLD.state = 'credit_note_issued' AND NEW.state = 'paid_out')
  )
BEGIN
  SELECT RAISE(ABORT, 'state_machine: refund request transition not allowed');
END;

CREATE TRIGGER invoice_refund_request_recorded_facts
BEFORE UPDATE ON invoice_refund_request
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture) AND (
  NEW.id IS NOT OLD.id OR NEW.invoice_id IS NOT OLD.invoice_id
  OR NEW.snapshot_hash IS NOT OLD.snapshot_hash OR NEW.method IS NOT OLD.method
  OR NEW.amount_paise IS NOT OLD.amount_paise OR NEW.lines IS NOT OLD.lines
  OR NEW.reason IS NOT OLD.reason OR NEW.requested_by IS NOT OLD.requested_by
  OR NEW.requested_at IS NOT OLD.requested_at
  OR (OLD.decision IS NOT NULL AND (NEW.decision IS NOT OLD.decision
    OR NEW.decision_note IS NOT OLD.decision_note OR NEW.decided_by IS NOT OLD.decided_by
    OR NEW.decided_at IS NOT OLD.decided_at))
  OR (OLD.credit_reason IS NOT NULL AND NEW.credit_reason IS NOT OLD.credit_reason)
  OR (OLD.credit_note_id IS NOT NULL AND NEW.credit_note_id IS NOT OLD.credit_note_id)
  OR (OLD.refused_code IS NOT NULL AND (NEW.refused_code IS NOT OLD.refused_code
    OR NEW.refused_message IS NOT OLD.refused_message))
  OR (OLD.withdrawn_at IS NOT NULL AND (NEW.withdrawn_by IS NOT OLD.withdrawn_by
    OR NEW.withdrawn_at IS NOT OLD.withdrawn_at))
  OR (OLD.paid_out_at IS NOT NULL AND (NEW.paid_out_method IS NOT OLD.paid_out_method
    OR NEW.paid_out_reference IS NOT OLD.paid_out_reference OR NEW.paid_out_on IS NOT OLD.paid_out_on
    OR NEW.paid_out_by IS NOT OLD.paid_out_by OR NEW.paid_out_at IS NOT OLD.paid_out_at)))
BEGIN
  SELECT RAISE(ABORT, 'state_machine: a refund request keeps its recorded facts');
END;

CREATE TRIGGER invoice_refund_request_state_facts
BEFORE UPDATE ON invoice_refund_request
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture) AND (
  (NEW.state = 'requested' AND (NEW.decision IS NOT NULL OR NEW.withdrawn_at IS NOT NULL))
  OR (NEW.state = 'rejected' AND NEW.decision IS NOT 'rejected')
  OR (NEW.state = 'withdrawn' AND (NEW.decision IS NOT NULL
    OR NEW.withdrawn_by IS NULL OR NEW.withdrawn_at IS NULL))
  OR (NEW.state IN ('approved', 'credit_note_pending', 'credit_note_issued',
      'credit_note_refused', 'paid_out') AND NEW.decision IS NOT 'approved')
  OR (NEW.state IN ('credit_note_pending', 'credit_note_issued', 'credit_note_refused',
      'paid_out') AND NEW.credit_reason IS NULL)
  OR (NEW.state = 'credit_note_pending' AND NOT EXISTS (
    SELECT 1 FROM invoice_credit_note_command AS c WHERE c.request_id = NEW.id))
  OR (NEW.state IN ('credit_note_issued', 'paid_out') AND NOT EXISTS (
    SELECT 1 FROM issued_credit_note AS cn
    WHERE cn.id = NEW.credit_note_id AND cn.refund_request_id = NEW.id))
  OR (NEW.state NOT IN ('credit_note_issued', 'paid_out') AND NEW.credit_note_id IS NOT NULL)
  OR (NEW.state = 'credit_note_refused' AND (NEW.refused_code IS NULL OR NEW.refused_message IS NULL))
  OR (NEW.state = 'paid_out' AND (NEW.paid_out_method IS NULL OR NEW.paid_out_on IS NULL
    OR NEW.paid_out_by IS NULL OR NEW.paid_out_at IS NULL
    OR (NEW.paid_out_method <> 'cash' AND NEW.paid_out_reference IS NULL)
    OR NEW.paid_out_on < (SELECT date(cn.issued_at, '+330 minutes') FROM issued_credit_note AS cn
      WHERE cn.id = NEW.credit_note_id))))
BEGIN
  SELECT RAISE(ABORT, 'state_machine: a refund request state is missing its facts');
END;

-- An issued credit note is exactly what its refund request asked for.
CREATE TRIGGER issued_credit_note_matches_request
BEFORE INSERT ON issued_credit_note
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT EXISTS (SELECT 1 FROM issued_credit_note WHERE id = NEW.id)
  AND NOT EXISTS (SELECT 1 FROM invoice_refund_request AS r
    JOIN issued_invoice AS i ON i.id = r.invoice_id
    WHERE r.id = NEW.refund_request_id AND r.state = 'credit_note_pending'
      AND r.invoice_id = NEW.invoice_id AND i.branch_id = NEW.branch_id
      AND r.amount_paise = NEW.amount_paise AND r.credit_reason = NEW.reason)
BEGIN
  SELECT RAISE(ABORT, 'state_machine: a credit note matches its pending refund request');
END;

CREATE TRIGGER issued_credit_note_fixed BEFORE UPDATE ON issued_credit_note
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: issued credit notes never change'); END;
CREATE TRIGGER issued_credit_note_kept BEFORE DELETE ON issued_credit_note
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: issued credit notes are kept'); END;

CREATE TRIGGER credit_note_line_fact_fixed BEFORE UPDATE ON credit_note_line_fact
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: credit note lines never change'); END;
CREATE TRIGGER credit_note_line_fact_kept BEFORE DELETE ON credit_note_line_fact
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: credit note lines are kept'); END;

-- SM-5 credit-note command ------------------------------------------------

CREATE TRIGGER invoice_credit_note_command_created_queued
BEFORE INSERT ON invoice_credit_note_command
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT EXISTS (SELECT 1 FROM invoice_credit_note_command WHERE request_id = NEW.request_id)
  AND (NEW.state IS NOT 'queued' OR NEW.attempts IS NOT 0 OR NEW.first_attempt_at IS NOT NULL
    OR NEW.last_status IS NOT NULL OR NEW.failure IS NOT NULL OR NEW.finished_at IS NOT NULL
    OR NOT EXISTS (SELECT 1 FROM invoice_refund_request AS r
      WHERE r.id = NEW.request_id AND r.state = 'approved' AND r.credit_reason IS NOT NULL))
BEGIN
  SELECT RAISE(ABORT, 'state_machine: a credit-note request starts queued, for an approved refund');
END;

CREATE TRIGGER invoice_credit_note_command_transition
BEFORE UPDATE OF state ON invoice_credit_note_command
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NEW.state IS NOT OLD.state
  AND NOT (
    (OLD.state IN ('queued', 'retry') AND NEW.state = 'sending')
    OR (OLD.state = 'sending' AND NEW.state IN ('issued', 'refused', 'retry', 'failed'))
    OR (OLD.state = 'failed' AND NEW.state = 'queued')
  )
BEGIN
  SELECT RAISE(ABORT, 'state_machine: credit-note request transition not allowed');
END;

CREATE TRIGGER invoice_credit_note_command_pinned
BEFORE UPDATE ON invoice_credit_note_command
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture) AND (
  NEW.request_id IS NOT OLD.request_id OR NEW.body IS NOT OLD.body
  OR NEW.created_at IS NOT OLD.created_at OR NEW.attempts < OLD.attempts
  OR (OLD.first_attempt_at IS NOT NULL AND NEW.first_attempt_at IS NOT OLD.first_attempt_at)
  OR OLD.state IN ('issued', 'refused'))
BEGIN
  SELECT RAISE(ABORT, 'state_machine: a credit-note request keeps its body, and its outcome once known');
END;

CREATE TRIGGER invoice_credit_note_command_state_facts
BEFORE UPDATE ON invoice_credit_note_command
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture) AND (
  (NEW.state IN ('sending', 'retry', 'issued', 'refused', 'failed')
    AND (NEW.attempts < 1 OR NEW.first_attempt_at IS NULL))
  OR (NEW.state IN ('issued', 'refused', 'failed') AND NEW.finished_at IS NULL)
  OR (NEW.state IN ('queued', 'sending', 'retry') AND NEW.finished_at IS NOT NULL)
  OR (NEW.state IN ('retry', 'failed') AND NEW.failure IS NULL)
  OR (NEW.state = 'issued' AND NOT EXISTS (
    SELECT 1 FROM issued_credit_note AS cn WHERE cn.refund_request_id = NEW.request_id))
  OR (NEW.state = 'refused' AND NOT EXISTS (
    SELECT 1 FROM invoice_refund_request AS r WHERE r.id = NEW.request_id
      AND r.state = 'credit_note_refused')))
BEGIN
  SELECT RAISE(ABORT, 'state_machine: a credit-note request state is missing its facts');
END;

CREATE TRIGGER invoice_credit_note_command_kept BEFORE DELETE ON invoice_credit_note_command
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: credit-note requests are kept'); END;

-- SM-1 per document: an invoice's own emails and each credit note's email are
-- separate documents, so one waiting doesn't hold up another.
DROP TRIGGER invoice_delivery_one_open_operation;
CREATE TRIGGER invoice_delivery_one_open_operation
BEFORE INSERT ON invoice_delivery
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT EXISTS (SELECT 1 FROM invoice_delivery WHERE operation_id = NEW.operation_id)
  AND EXISTS (SELECT 1 FROM invoice_delivery AS d WHERE d.invoice_id = NEW.invoice_id
    AND d.credit_note_id IS NEW.credit_note_id
    AND (d.state IN ('queued', 'retry', 'sending', 'uncertain')
      OR d.provider_status IN ('delayed', 'suppressed', 'complained')))
BEGIN
  SELECT RAISE(ABORT, 'state_machine: another email of this invoice is open or blocked');
END;

CREATE TRIGGER invoice_delivery_credit_note_document
BEFORE INSERT ON invoice_delivery
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT EXISTS (SELECT 1 FROM invoice_delivery WHERE operation_id = NEW.operation_id)
  AND ((NEW.operation_id LIKE 'credit-note:%') IS NOT (NEW.credit_note_id IS NOT NULL)
    OR (NEW.credit_note_id IS NOT NULL AND (NEW.operation_id IS NOT 'credit-note:' || NEW.credit_note_id
      OR NOT EXISTS (SELECT 1 FROM issued_credit_note AS cn
        WHERE cn.id = NEW.credit_note_id AND cn.invoice_id = NEW.invoice_id))))
BEGIN
  SELECT RAISE(ABORT, 'state_machine: a credit note email is its own operation, on its invoice');
END;

CREATE TRIGGER invoice_delivery_document_fixed
BEFORE UPDATE OF credit_note_id ON invoice_delivery
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NEW.credit_note_id IS NOT OLD.credit_note_id
BEGIN
  SELECT RAISE(ABORT, 'state_machine: an invoice email keeps its identity and pinned request');
END;

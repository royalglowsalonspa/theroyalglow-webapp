-- Explicit state machines (finance-platform design §5, src/state-machines.ts).
-- Each trigger refuses a change its machine doesn't list, whatever writes it.
--
-- Test fixtures that must build a historic or impossible row do it inside ONE
-- batch that inserts a row into invoice_state_fixture first and deletes it
-- last. Application code never writes that table; a row left in it is a fault.

CREATE TABLE invoice_state_fixture (
  reason TEXT PRIMARY KEY NOT NULL CHECK (length(reason) BETWEEN 1 AND 200)
) STRICT;

-- SM-1 email delivery operation -------------------------------------------

CREATE TRIGGER invoice_delivery_created_queued
BEFORE INSERT ON invoice_delivery
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT EXISTS (SELECT 1 FROM invoice_delivery WHERE operation_id = NEW.operation_id)
  AND (NEW.state IS NOT 'queued' OR NEW.attempts IS NOT 0 OR NEW.first_attempt_at IS NOT NULL
    OR NEW.request_hash IS NOT NULL OR NEW.callback_tag IS NOT NULL OR NEW.provider_id IS NOT NULL
    OR NEW.provider_status IS NOT NULL OR NEW.provider_event_at IS NOT NULL
    OR NEW.failure IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'state_machine: an invoice email starts queued, with no attempt');
END;

CREATE TRIGGER invoice_delivery_one_open_operation
BEFORE INSERT ON invoice_delivery
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT EXISTS (SELECT 1 FROM invoice_delivery WHERE operation_id = NEW.operation_id)
  AND EXISTS (SELECT 1 FROM invoice_delivery AS d WHERE d.invoice_id = NEW.invoice_id
    AND (d.state IN ('queued', 'retry', 'sending', 'uncertain')
      OR d.provider_status IN ('delayed', 'suppressed', 'complained')))
BEGIN
  SELECT RAISE(ABORT, 'state_machine: another email of this invoice is open or blocked');
END;

CREATE TRIGGER invoice_delivery_transition
BEFORE UPDATE OF state ON invoice_delivery
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NEW.state IS NOT OLD.state
  AND NOT (
    (OLD.state IN ('queued', 'retry') AND NEW.state = 'sending')
    OR (OLD.state = 'sending' AND NEW.state IN ('accepted', 'retry', 'failed', 'uncertain'))
    OR (OLD.state IN ('retry', 'uncertain', 'failed') AND NEW.state = 'accepted')
    OR (OLD.state IN ('queued', 'retry') AND NEW.state = 'failed')
  )
BEGIN
  SELECT RAISE(ABORT, 'state_machine: invoice email transition not allowed');
END;

CREATE TRIGGER invoice_delivery_pinned_facts
BEFORE UPDATE ON invoice_delivery
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture) AND (
  NEW.operation_id IS NOT OLD.operation_id OR NEW.invoice_id IS NOT OLD.invoice_id
  OR NEW.requested_by IS NOT OLD.requested_by OR NEW.requested_at IS NOT OLD.requested_at
  OR NEW.attempts < OLD.attempts
  OR (OLD.first_attempt_at IS NOT NULL AND NEW.first_attempt_at IS NOT OLD.first_attempt_at)
  OR (OLD.request_hash IS NOT NULL AND NEW.request_hash IS NOT OLD.request_hash)
  OR (OLD.callback_tag IS NOT NULL AND NEW.callback_tag IS NOT OLD.callback_tag)
  OR (OLD.provider_id IS NOT NULL AND NEW.provider_id IS NOT OLD.provider_id)
  OR (OLD.provider_status IS NOT NULL AND NEW.provider_status IS NULL))
BEGIN
  SELECT RAISE(ABORT, 'state_machine: an invoice email keeps its identity and pinned request');
END;

CREATE TRIGGER invoice_delivery_state_facts
BEFORE UPDATE ON invoice_delivery
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture) AND (
  (NEW.state IN ('sending', 'retry', 'accepted', 'uncertain')
    AND (NEW.attempts < 1 OR NEW.first_attempt_at IS NULL))
  OR (NEW.state = 'accepted' AND NEW.provider_id IS NULL)
  OR (NEW.state = 'uncertain' AND NEW.request_hash IS NULL)
  OR (NEW.state IN ('failed', 'uncertain') AND NEW.failure IS NULL)
  OR (NEW.provider_status IS NOT NULL
    AND (NEW.state IS NOT 'accepted' OR NEW.provider_event_at IS NULL)))
BEGIN
  SELECT RAISE(ABORT, 'state_machine: an invoice email state is missing its facts');
END;

-- SM-2 provider outcome: phases sent 1, delayed 2, delivered/bounced/failed 3,
-- suppressed 4, complained 5. Never lower; within a phase only newer, except
-- the same-instant wins delivered → failed/bounced and failed → bounced.
CREATE TRIGGER invoice_delivery_provider_outcome
BEFORE UPDATE OF provider_status, provider_event_at ON invoice_delivery
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND OLD.provider_status IS NOT NULL AND NEW.provider_status IS NOT NULL AND (
    (CASE NEW.provider_status WHEN 'sent' THEN 1 WHEN 'delayed' THEN 2
      WHEN 'suppressed' THEN 4 WHEN 'complained' THEN 5 ELSE 3 END)
    < (CASE OLD.provider_status WHEN 'sent' THEN 1 WHEN 'delayed' THEN 2
      WHEN 'suppressed' THEN 4 WHEN 'complained' THEN 5 ELSE 3 END)
    OR ((CASE NEW.provider_status WHEN 'sent' THEN 1 WHEN 'delayed' THEN 2
        WHEN 'suppressed' THEN 4 WHEN 'complained' THEN 5 ELSE 3 END)
      = (CASE OLD.provider_status WHEN 'sent' THEN 1 WHEN 'delayed' THEN 2
        WHEN 'suppressed' THEN 4 WHEN 'complained' THEN 5 ELSE 3 END)
      AND (NEW.provider_event_at < OLD.provider_event_at
        OR (NEW.provider_event_at = OLD.provider_event_at
          AND NEW.provider_status IS NOT OLD.provider_status
          AND NOT ((OLD.provider_status = 'delivered' AND NEW.provider_status IN ('failed', 'bounced'))
            OR (OLD.provider_status = 'failed' AND NEW.provider_status = 'bounced'))))))
BEGIN
  SELECT RAISE(ABORT, 'state_machine: a provider outcome never moves back');
END;

-- SM-3 refund request (decision part) --------------------------------------

CREATE TRIGGER invoice_refund_request_created_open
BEFORE INSERT ON invoice_refund_request
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT EXISTS (SELECT 1 FROM invoice_refund_request WHERE id = NEW.id)
  AND (NEW.decision IS NOT NULL
    OR NEW.amount_paise + (SELECT COALESCE(SUM(r.amount_paise), 0) FROM invoice_refund_request AS r
      WHERE r.invoice_id = NEW.invoice_id AND r.decision IS NOT 'rejected')
      > (SELECT i.total_paise FROM issued_invoice AS i WHERE i.id = NEW.invoice_id))
BEGIN
  SELECT RAISE(ABORT, 'state_machine: a refund request starts undecided, within the invoice total');
END;

CREATE TRIGGER invoice_refund_request_decided_once
BEFORE UPDATE ON invoice_refund_request
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture) AND (
  NEW.id IS NOT OLD.id OR NEW.invoice_id IS NOT OLD.invoice_id
  OR NEW.snapshot_hash IS NOT OLD.snapshot_hash OR NEW.method IS NOT OLD.method
  OR NEW.amount_paise IS NOT OLD.amount_paise OR NEW.lines IS NOT OLD.lines
  OR NEW.reason IS NOT OLD.reason OR NEW.requested_by IS NOT OLD.requested_by
  OR NEW.requested_at IS NOT OLD.requested_at
  OR (OLD.decision IS NOT NULL AND (NEW.decision IS NOT OLD.decision
    OR NEW.decision_note IS NOT OLD.decision_note OR NEW.decided_by IS NOT OLD.decided_by
    OR NEW.decided_at IS NOT OLD.decided_at)))
BEGIN
  SELECT RAISE(ABORT, 'state_machine: a refund request and its decision never change');
END;

CREATE TRIGGER invoice_refund_request_kept
BEFORE DELETE ON invoice_refund_request
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN
  SELECT RAISE(ABORT, 'state_machine: refund requests are kept');
END;

-- SM-6 cash day --------------------------------------------------------------

CREATE TRIGGER invoice_cash_close_draft_next_revision
BEFORE INSERT ON invoice_cash_close_draft
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT EXISTS (SELECT 1 FROM invoice_cash_close_draft WHERE id = NEW.id)
  AND NEW.revision IS NOT (SELECT COALESCE(MAX(d.revision), 0) + 1 FROM invoice_cash_close_draft AS d
    WHERE d.source = NEW.source AND d.branch_id = NEW.branch_id AND d.day = NEW.day)
BEGIN
  SELECT RAISE(ABORT, 'state_machine: cash close revisions are consecutive');
END;

CREATE TRIGGER invoice_cash_close_approval_latest
BEFORE INSERT ON invoice_cash_close_approval
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT EXISTS (SELECT 1 FROM invoice_cash_close_approval WHERE draft_id = NEW.draft_id)
  AND NOT EXISTS (SELECT 1 FROM invoice_cash_close_draft AS d
    WHERE d.id = NEW.draft_id AND (d.variance_paise = 0 OR length(trim(NEW.note)) > 0)
      AND d.revision = (SELECT MAX(x.revision) FROM invoice_cash_close_draft AS x
        WHERE x.source = d.source AND x.branch_id = d.branch_id AND x.day = d.day))
BEGIN
  SELECT RAISE(ABORT, 'state_machine: only the latest cash count is approved, with a note for a variance');
END;

CREATE TRIGGER invoice_cash_deposit_matches_approval
BEFORE INSERT ON invoice_cash_deposit_evidence
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT (NEW.request_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM invoice_cash_deposit_evidence WHERE request_id = NEW.request_id))
  AND (NEW.voided_at IS NOT NULL OR NOT EXISTS (
    SELECT 1 FROM invoice_cash_close_draft AS d
    JOIN invoice_cash_close_approval AS a ON a.draft_id = d.id
    WHERE d.id = NEW.draft_id AND d.source = NEW.source AND d.branch_id = NEW.branch_id
      AND d.day = NEW.day AND d.deposits_paise > 0 AND d.deposits_paise = NEW.amount_paise
      AND d.revision = (SELECT MAX(x.revision) FROM invoice_cash_close_draft AS x
        WHERE x.source = d.source AND x.branch_id = d.branch_id AND x.day = d.day)))
BEGIN
  SELECT RAISE(ABORT, 'state_machine: deposit evidence needs the latest approved count and its amount');
END;

CREATE TRIGGER invoice_cash_deposit_void_only
BEFORE UPDATE ON invoice_cash_deposit_evidence
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture) AND (
  OLD.voided_at IS NOT NULL OR NEW.voided_at IS NULL
  OR NEW.id IS NOT OLD.id OR NEW.request_id IS NOT OLD.request_id
  OR NEW.source IS NOT OLD.source OR NEW.branch_id IS NOT OLD.branch_id
  OR NEW.day IS NOT OLD.day OR NEW.draft_id IS NOT OLD.draft_id
  OR NEW.credited_on IS NOT OLD.credited_on OR NEW.reference IS NOT OLD.reference
  OR NEW.amount_paise IS NOT OLD.amount_paise OR NEW.recorded_by IS NOT OLD.recorded_by
  OR NEW.recorded_at IS NOT OLD.recorded_at)
BEGIN
  SELECT RAISE(ABORT, 'state_machine: deposit evidence can only be voided, once');
END;

CREATE TRIGGER invoice_cash_deposit_kept
BEFORE DELETE ON invoice_cash_deposit_evidence
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN
  SELECT RAISE(ABORT, 'state_machine: deposit evidence is kept');
END;

-- A day with no count has no row (open).
CREATE VIEW invoice_cash_day_state AS
SELECT latest.source, latest.branch_id, latest.day, latest.id AS latest_draft_id,
  latest.revision AS latest_revision, deposit.draft_id AS deposit_draft_id,
  CASE
    WHEN deposit.draft_id IS NOT NULL AND deposit.draft_id <> latest.id THEN 'deposit_superseded'
    WHEN deposit.draft_id IS NOT NULL THEN 'deposited'
    WHEN approval.draft_id IS NOT NULL THEN 'approved'
    ELSE 'counted'
  END AS state
FROM invoice_cash_close_draft AS latest
LEFT JOIN invoice_cash_close_approval AS approval ON approval.draft_id = latest.id
LEFT JOIN invoice_cash_deposit_evidence AS deposit ON deposit.source = latest.source
  AND deposit.branch_id = latest.branch_id AND deposit.day = latest.day
  AND deposit.voided_at IS NULL
WHERE latest.revision = (SELECT MAX(x.revision) FROM invoice_cash_close_draft AS x
  WHERE x.source = latest.source AND x.branch_id = latest.branch_id AND x.day = latest.day);

-- SM-7 supplier bill and payment -----------------------------------------

CREATE TRIGGER invoice_supplier_bill_void_only
BEFORE UPDATE ON invoice_supplier_bill
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture) AND (
  OLD.voided_at IS NOT NULL OR NEW.voided_at IS NULL
  OR NEW.id IS NOT OLD.id OR NEW.source IS NOT OLD.source OR NEW.branch_id IS NOT OLD.branch_id
  OR NEW.supplier IS NOT OLD.supplier OR NEW.bill_number IS NOT OLD.bill_number
  OR NEW.billed_on IS NOT OLD.billed_on OR NEW.category IS NOT OLD.category
  OR NEW.total_paise IS NOT OLD.total_paise OR NEW.gst_paise IS NOT OLD.gst_paise
  OR NEW.recorded_by IS NOT OLD.recorded_by OR NEW.recorded_at IS NOT OLD.recorded_at
  OR EXISTS (SELECT 1 FROM invoice_supplier_payment AS p
    WHERE p.bill_id = OLD.id AND p.voided_at IS NULL))
BEGIN
  SELECT RAISE(ABORT, 'state_machine: a supplier bill can only be voided, once, with no active payment');
END;

CREATE TRIGGER invoice_supplier_bill_kept
BEFORE DELETE ON invoice_supplier_bill
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN
  SELECT RAISE(ABORT, 'state_machine: supplier bills are kept');
END;

CREATE TRIGGER invoice_supplier_payment_fits_bill
BEFORE INSERT ON invoice_supplier_payment
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT EXISTS (SELECT 1 FROM invoice_supplier_payment WHERE id = NEW.id)
  AND (NEW.voided_at IS NOT NULL OR NOT EXISTS (
    SELECT 1 FROM invoice_supplier_bill AS b
    WHERE b.id = NEW.bill_id AND b.voided_at IS NULL AND NEW.paid_on >= b.billed_on
      AND b.total_paise >= NEW.amount_paise + (SELECT COALESCE(SUM(p.amount_paise), 0)
        FROM invoice_supplier_payment AS p WHERE p.bill_id = b.id AND p.voided_at IS NULL)))
BEGIN
  SELECT RAISE(ABORT, 'state_machine: a payment needs an open bill and fits its balance');
END;

CREATE TRIGGER invoice_supplier_payment_void_only
BEFORE UPDATE ON invoice_supplier_payment
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture) AND (
  OLD.voided_at IS NOT NULL OR NEW.voided_at IS NULL
  OR NEW.id IS NOT OLD.id OR NEW.bill_id IS NOT OLD.bill_id OR NEW.paid_on IS NOT OLD.paid_on
  OR NEW.method IS NOT OLD.method OR NEW.reference IS NOT OLD.reference
  OR NEW.amount_paise IS NOT OLD.amount_paise OR NEW.recorded_by IS NOT OLD.recorded_by
  OR NEW.recorded_at IS NOT OLD.recorded_at)
BEGIN
  SELECT RAISE(ABORT, 'state_machine: a supplier payment can only be voided, once');
END;

CREATE TRIGGER invoice_supplier_payment_kept
BEFORE DELETE ON invoice_supplier_payment
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN
  SELECT RAISE(ABORT, 'state_machine: supplier payments are kept');
END;

CREATE VIEW invoice_supplier_bill_state AS
SELECT b.id AS bill_id, b.source, b.branch_id, b.total_paise, paid.paise AS paid_paise,
  CASE
    WHEN b.voided_at IS NOT NULL THEN 'voided'
    WHEN paid.paise = 0 THEN 'unpaid'
    WHEN paid.paise < b.total_paise THEN 'partly_paid'
    ELSE 'paid'
  END AS state
FROM invoice_supplier_bill AS b
JOIN (SELECT bill.id AS bill_id, COALESCE(SUM(payment.amount_paise), 0) AS paise
  FROM invoice_supplier_bill AS bill
  LEFT JOIN invoice_supplier_payment AS payment
    ON payment.bill_id = bill.id AND payment.voided_at IS NULL
  GROUP BY bill.id) AS paid ON paid.bill_id = b.id;

-- Access policy sync (single row) ------------------------------------------

CREATE TRIGGER invoice_access_sync_transition
BEFORE UPDATE ON invoice_access_sync
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture) AND (
  (NEW.status = 'pending' AND OLD.status IS NOT 'pending')
  OR (NEW.status = 'confirmed' AND NEW.checked_at IS NULL))
BEGIN
  SELECT RAISE(ABORT, 'state_machine: access sync only confirms with a check time');
END;

-- SM-10 roster and snapshots move forward only ------------------------------

CREATE TRIGGER invoice_roster_state_forward
BEFORE UPDATE ON invoice_roster_state
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture) AND (
  NEW.revision < OLD.revision
  OR (NEW.revision = OLD.revision AND (NEW.body_hash IS NOT OLD.body_hash
    OR NEW.developer_email IS NOT OLD.developer_email)))
BEGIN
  SELECT RAISE(ABORT, 'state_machine: the access roster only moves to a newer revision');
END;

CREATE TRIGGER invoice_checkout_collections_forward
BEFORE UPDATE ON invoice_checkout_collections
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture) AND (
  NEW.source IS NOT OLD.source OR NEW.branch_id IS NOT OLD.branch_id OR NEW.month IS NOT OLD.month
  OR NEW.observed_at < OLD.observed_at
  OR (NEW.observed_at = OLD.observed_at AND NEW.body IS NOT OLD.body))
BEGIN
  SELECT RAISE(ABORT, 'state_machine: a snapshot only moves to a newer observation');
END;

CREATE TRIGGER invoice_source_coverage_forward
BEFORE UPDATE ON invoice_source_coverage
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture) AND (
  NEW.source IS NOT OLD.source OR NEW.branch_id IS NOT OLD.branch_id OR NEW.month IS NOT OLD.month
  OR NEW.observed_at < OLD.observed_at
  OR (NEW.observed_at = OLD.observed_at AND NEW.body IS NOT OLD.body))
BEGIN
  SELECT RAISE(ABORT, 'state_machine: a snapshot only moves to a newer observation');
END;

CREATE TRIGGER invoice_branch_settlement_forward
BEFORE UPDATE ON invoice_branch_settlement
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture) AND (
  NEW.source IS NOT OLD.source OR NEW.branch_id IS NOT OLD.branch_id OR NEW.month IS NOT OLD.month
  OR NEW.observed_at < OLD.observed_at
  OR (NEW.observed_at = OLD.observed_at AND NEW.body IS NOT OLD.body))
BEGIN
  SELECT RAISE(ABORT, 'state_machine: a snapshot only moves to a newer observation');
END;

-- SM-10 records that never change ------------------------------------------

CREATE TRIGGER invoice_register_fact_fixed
BEFORE UPDATE ON invoice_register_fact
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture) AND (
  NEW.has_split_payment < OLD.has_split_payment
  OR NEW.invoice_id IS NOT OLD.invoice_id OR NEW.received_at IS NOT OLD.received_at
  OR NEW.issuer_name IS NOT OLD.issuer_name OR NEW.issuer_gstin IS NOT OLD.issuer_gstin
  OR NEW.invoice_type IS NOT OLD.invoice_type
  OR NEW.payment_status_at_issue IS NOT OLD.payment_status_at_issue
  OR NEW.tax_review_status IS NOT OLD.tax_review_status
  OR NEW.financial_year IS NOT OLD.financial_year OR NEW.payment_method IS NOT OLD.payment_method
  OR NEW.subtotal_paise IS NOT OLD.subtotal_paise OR NEW.discount_paise IS NOT OLD.discount_paise
  OR NEW.taxable_value_paise IS NOT OLD.taxable_value_paise
  OR NEW.cgst_paise IS NOT OLD.cgst_paise OR NEW.sgst_paise IS NOT OLD.sgst_paise
  OR NEW.gst_paise IS NOT OLD.gst_paise)
BEGIN
  SELECT RAISE(ABORT, 'state_machine: register facts never change (split payment may only be added)');
END;

CREATE TRIGGER issued_invoice_fixed BEFORE UPDATE ON issued_invoice
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: issued invoices never change'); END;
CREATE TRIGGER issued_invoice_kept BEFORE DELETE ON issued_invoice
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: issued invoices are kept'); END;

CREATE TRIGGER invoice_register_fact_kept BEFORE DELETE ON invoice_register_fact
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: register facts are kept'); END;

CREATE TRIGGER invoice_line_tax_fact_fixed BEFORE UPDATE ON invoice_line_tax_fact
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: line tax facts never change'); END;
CREATE TRIGGER invoice_line_tax_fact_kept BEFORE DELETE ON invoice_line_tax_fact
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: line tax facts are kept'); END;

CREATE TRIGGER original_invoice_archive_fixed BEFORE UPDATE ON original_invoice_archive
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: archived originals never change'); END;
CREATE TRIGGER original_invoice_archive_kept BEFORE DELETE ON original_invoice_archive
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: archived originals are kept'); END;

CREATE TRIGGER invoice_monthly_close_draft_fixed BEFORE UPDATE ON invoice_monthly_close_draft
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: month close drafts never change'); END;
CREATE TRIGGER invoice_monthly_close_draft_kept BEFORE DELETE ON invoice_monthly_close_draft
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: month close drafts are kept'); END;

CREATE TRIGGER invoice_monthly_close_download_fixed BEFORE UPDATE ON invoice_monthly_close_download
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: download records never change'); END;
CREATE TRIGGER invoice_monthly_close_download_kept BEFORE DELETE ON invoice_monthly_close_download
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: download records are kept'); END;

CREATE TRIGGER invoice_monthly_close_review_fixed BEFORE UPDATE ON invoice_monthly_close_review
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: month close reviews never change'); END;
CREATE TRIGGER invoice_monthly_close_review_kept BEFORE DELETE ON invoice_monthly_close_review
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: month close reviews are kept'); END;

CREATE TRIGGER invoice_register_export_fixed BEFORE UPDATE ON invoice_register_export
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: export records never change'); END;
CREATE TRIGGER invoice_register_export_kept BEFORE DELETE ON invoice_register_export
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: export records are kept'); END;

CREATE TRIGGER invoice_cash_close_month_export_fixed BEFORE UPDATE ON invoice_cash_close_month_export
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: export records never change'); END;
CREATE TRIGGER invoice_cash_close_month_export_kept BEFORE DELETE ON invoice_cash_close_month_export
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: export records are kept'); END;

CREATE TRIGGER invoice_supplier_register_export_fixed BEFORE UPDATE ON invoice_supplier_register_export
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: export records never change'); END;
CREATE TRIGGER invoice_supplier_register_export_kept BEFORE DELETE ON invoice_supplier_register_export
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: export records are kept'); END;

CREATE TRIGGER invoice_supplier_bill_evidence_fixed BEFORE UPDATE ON invoice_supplier_bill_evidence
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: bill evidence never changes'); END;
CREATE TRIGGER invoice_supplier_bill_evidence_kept BEFORE DELETE ON invoice_supplier_bill_evidence
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: bill evidence is kept'); END;

CREATE TRIGGER invoice_email_webhook_receipt_fixed BEFORE UPDATE ON invoice_email_webhook_receipt
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: provider receipts never change'); END;
CREATE TRIGGER invoice_email_webhook_receipt_kept BEFORE DELETE ON invoice_email_webhook_receipt
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: provider receipts are kept'); END;

CREATE TRIGGER invoice_delivery_review_fixed BEFORE UPDATE ON invoice_delivery_review
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: send reviews never change'); END;
CREATE TRIGGER invoice_delivery_review_kept BEFORE DELETE ON invoice_delivery_review
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: send reviews are kept'); END;

CREATE TRIGGER invoice_statement_import_fixed BEFORE UPDATE ON invoice_statement_import
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: statement imports never change'); END;
CREATE TRIGGER invoice_statement_import_kept BEFORE DELETE ON invoice_statement_import
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: statement imports are kept'); END;

CREATE TRIGGER invoice_statement_entry_fixed BEFORE UPDATE ON invoice_statement_entry
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: statement lines never change'); END;
CREATE TRIGGER invoice_statement_entry_kept BEFORE DELETE ON invoice_statement_entry
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: statement lines are kept'); END;

CREATE TRIGGER invoice_grant_change_fixed BEFORE UPDATE ON invoice_grant_change
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: access history never changes'); END;
CREATE TRIGGER invoice_grant_change_kept BEFORE DELETE ON invoice_grant_change
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: access history is kept'); END;

CREATE TRIGGER invoice_settlement_grant_change_fixed BEFORE UPDATE ON invoice_settlement_grant_change
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: access history never changes'); END;
CREATE TRIGGER invoice_settlement_grant_change_kept BEFORE DELETE ON invoice_settlement_grant_change
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: access history is kept'); END;

CREATE TRIGGER invoice_cash_close_draft_fixed BEFORE UPDATE ON invoice_cash_close_draft
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: a cash count revision never changes'); END;
CREATE TRIGGER invoice_cash_close_draft_kept BEFORE DELETE ON invoice_cash_close_draft
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: cash count revisions are kept'); END;

CREATE TRIGGER invoice_cash_close_approval_fixed BEFORE UPDATE ON invoice_cash_close_approval
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: a cash approval never changes'); END;
CREATE TRIGGER invoice_cash_close_approval_kept BEFORE DELETE ON invoice_cash_close_approval
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: cash approvals are kept'); END;

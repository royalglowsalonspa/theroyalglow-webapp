-- Month close (finance-platform design SM-8): a branch's IST month is open
-- until its Owner closes it on the CA's sign-off of the latest draft, and
-- closed until its Owner (or the Developer) reopens it with a reason. The
-- state is the latest event; every event is kept. While a month is closed,
-- nothing dated inside it can be added or voided: cash counts, approvals and
-- deposits, supplier bills and payments, refund payouts, close drafts and CA
-- feedback. Documents Admin issued keep arriving (they are legal records); the
-- view invoice_month_close_late_document lists those that arrive after a close.
-- Fixtures bypass the triggers only through invoice_state_fixture (0032).

CREATE TABLE invoice_month_close_event (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(id) = 36),
  branch_id TEXT NOT NULL REFERENCES invoice_access_branch(branch_id),
  month TEXT NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'
    AND substr(month, 1, 4) <> '0000' AND substr(month, 6, 2) BETWEEN '01' AND '12'),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  kind TEXT NOT NULL CHECK (kind IN ('closed', 'reopened')),
  draft_id TEXT REFERENCES invoice_monthly_close_draft(id),
  reason TEXT CHECK (reason IS NULL OR (length(reason) BETWEEN 1 AND 500 AND length(trim(reason)) > 0)),
  actor_email TEXT NOT NULL,
  recorded_at INTEGER NOT NULL CHECK (recorded_at >= 0),
  -- On a close: the last issued invoice and credit note the portal held then
  -- (their rowids). Issued documents are only ever added, in rowid order, and
  -- never deleted, so anything of the month above these arrived after the
  -- close. A rebuild of either table must keep its rowids.
  invoice_watermark INTEGER CHECK (invoice_watermark >= 0),
  credit_note_watermark INTEGER CHECK (credit_note_watermark >= 0),
  UNIQUE (branch_id, month, seq),
  CHECK ((kind = 'closed' AND draft_id IS NOT NULL AND reason IS NULL
      AND invoice_watermark IS NOT NULL AND credit_note_watermark IS NOT NULL)
    OR (kind = 'reopened' AND draft_id IS NULL AND reason IS NOT NULL
      AND invoice_watermark IS NULL AND credit_note_watermark IS NULL))
) STRICT;

-- What a close draft holds, counted in the same read as its registers. Older
-- drafts have no counts and can't close a month: save a new draft.
ALTER TABLE invoice_monthly_close_draft ADD COLUMN invoice_count INTEGER
  CHECK (invoice_count >= 0);
ALTER TABLE invoice_monthly_close_draft ADD COLUMN credit_note_count INTEGER
  CHECK ((credit_note_count IS NULL AND invoice_count IS NULL)
    OR (credit_note_count >= 0 AND invoice_count IS NOT NULL));

-- Events alternate (closed, reopened, closed …), in order, by the branch
-- Owner (the Developer has owner rights everywhere). A close needs the month
-- to have ended in IST and the latest draft to carry the CA's sign-off (its
-- latest feedback, for the draft's exact bytes, is "reviewed") and to hold
-- every invoice and credit note of the month: documents are only added, so
-- equal counts are the same documents. Its watermarks are the portal's latest
-- documents at that moment.
CREATE TRIGGER invoice_month_close_event_transition
BEFORE INSERT ON invoice_month_close_event
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT EXISTS (SELECT 1 FROM invoice_month_close_event WHERE id = NEW.id)
  AND NOT (
    NEW.seq = (SELECT COALESCE(MAX(e.seq), 0) + 1 FROM invoice_month_close_event AS e
      WHERE e.branch_id = NEW.branch_id AND e.month = NEW.month)
    AND EXISTS (SELECT 1 FROM invoice_effective_grant AS g
      WHERE g.email = NEW.actor_email AND g.branch_id = NEW.branch_id AND g.role = 'owner')
    AND NEW.kind = CASE (SELECT e.kind FROM invoice_month_close_event AS e
        WHERE e.branch_id = NEW.branch_id AND e.month = NEW.month ORDER BY e.seq DESC LIMIT 1)
      WHEN 'closed' THEN 'reopened' ELSE 'closed' END
    AND (NEW.kind = 'reopened' OR (
      NEW.recorded_at >= (CAST(strftime('%s', NEW.month || '-01', '+1 month') AS INTEGER) - 19800) * 1000
      AND EXISTS (SELECT 1 FROM invoice_monthly_close_draft AS d
        WHERE d.id = NEW.draft_id AND d.branch_id = NEW.branch_id AND d.month = NEW.month
          AND d.version = (SELECT MAX(x.version) FROM invoice_monthly_close_draft AS x
            WHERE x.branch_id = d.branch_id AND x.month = d.month)
          AND (SELECT r.outcome FROM invoice_monthly_close_review AS r
            WHERE r.draft_id = d.id AND r.sha256 = d.sha256
            ORDER BY r.recorded_at DESC, r.id DESC LIMIT 1) = 'reviewed'
          AND d.invoice_count = (SELECT COUNT(*) FROM issued_invoice AS i
            WHERE i.branch_id = NEW.branch_id
              AND strftime('%Y-%m', i.issued_at, '+330 minutes') = NEW.month)
          AND d.credit_note_count = (SELECT COUNT(*) FROM issued_credit_note AS cn
            WHERE cn.branch_id = NEW.branch_id
              AND strftime('%Y-%m', cn.issued_at, '+330 minutes') = NEW.month))
      AND NEW.invoice_watermark = (SELECT COALESCE(MAX(rowid), 0) FROM issued_invoice)
      AND NEW.credit_note_watermark = (SELECT COALESCE(MAX(rowid), 0) FROM issued_credit_note)))
  )
BEGIN
  SELECT RAISE(ABORT, 'state_machine: the month can only be closed on the CA sign-off of its latest draft holding every document of the month, and reopened with a reason, by the branch Owner');
END;

CREATE TRIGGER invoice_month_close_event_fixed BEFORE UPDATE ON invoice_month_close_event
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: month close history never changes'); END;
CREATE TRIGGER invoice_month_close_event_kept BEFORE DELETE ON invoice_month_close_event
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: month close history is kept'); END;

-- A month with no event is open.
CREATE VIEW invoice_month_close_state AS
SELECT e.branch_id, e.month,
  CASE e.kind WHEN 'closed' THEN 'closed' ELSE 'open' END AS state,
  e.seq, e.draft_id, e.reason, e.actor_email, e.recorded_at,
  e.invoice_watermark, e.credit_note_watermark
FROM invoice_month_close_event AS e
WHERE e.seq = (SELECT MAX(x.seq) FROM invoice_month_close_event AS x
  WHERE x.branch_id = e.branch_id AND x.month = e.month);

-- Issued invoices and credit notes of a closed month that reached the portal
-- after it was closed (above its watermarks, so none is missed however its
-- clock read): the Owner reviews them and reopens the month if needed.
CREATE VIEW invoice_month_close_late_document AS
SELECT s.branch_id, s.month, 'invoice' AS kind, i.id AS document_id,
  i.invoice_number AS number, f.received_at
FROM invoice_month_close_state AS s
JOIN issued_invoice AS i ON i.branch_id = s.branch_id
  AND strftime('%Y-%m', i.issued_at, '+330 minutes') = s.month
  AND i.rowid > s.invoice_watermark
LEFT JOIN invoice_register_fact AS f ON f.invoice_id = i.id
WHERE s.state = 'closed'
UNION ALL
SELECT s.branch_id, s.month, 'credit_note', cn.id, cn.credit_note_number, cn.received_at
FROM invoice_month_close_state AS s
JOIN issued_credit_note AS cn ON cn.branch_id = s.branch_id
  AND strftime('%Y-%m', cn.issued_at, '+330 minutes') = s.month
  AND cn.rowid > s.credit_note_watermark
WHERE s.state = 'closed';

-- Locks: nothing dated inside a closed month is added or voided ------------

CREATE TRIGGER invoice_cash_close_draft_month_open
BEFORE INSERT ON invoice_cash_close_draft
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT EXISTS (SELECT 1 FROM invoice_cash_close_draft WHERE id = NEW.id)
  AND EXISTS (SELECT 1 FROM invoice_month_close_state AS s
    WHERE s.branch_id = NEW.branch_id AND s.month = substr(NEW.day, 1, 7) AND s.state = 'closed')
BEGIN SELECT RAISE(ABORT, 'state_machine: the month is closed; reopen it to change its records'); END;

CREATE TRIGGER invoice_cash_close_approval_month_open
BEFORE INSERT ON invoice_cash_close_approval
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT EXISTS (SELECT 1 FROM invoice_cash_close_approval WHERE draft_id = NEW.draft_id)
  AND EXISTS (SELECT 1 FROM invoice_cash_close_draft AS d
    JOIN invoice_month_close_state AS s ON s.branch_id = d.branch_id
      AND s.month = substr(d.day, 1, 7) AND s.state = 'closed'
    WHERE d.id = NEW.draft_id)
BEGIN SELECT RAISE(ABORT, 'state_machine: the month is closed; reopen it to change its records'); END;

CREATE TRIGGER invoice_cash_deposit_month_open
BEFORE INSERT ON invoice_cash_deposit_evidence
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT (NEW.request_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM invoice_cash_deposit_evidence WHERE request_id = NEW.request_id))
  AND EXISTS (SELECT 1 FROM invoice_month_close_state AS s
    WHERE s.branch_id = NEW.branch_id AND s.month = substr(NEW.day, 1, 7) AND s.state = 'closed')
BEGIN SELECT RAISE(ABORT, 'state_machine: the month is closed; reopen it to change its records'); END;

CREATE TRIGGER invoice_cash_deposit_void_month_open
BEFORE UPDATE ON invoice_cash_deposit_evidence
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND EXISTS (SELECT 1 FROM invoice_month_close_state AS s
    WHERE s.branch_id = OLD.branch_id AND s.month = substr(OLD.day, 1, 7) AND s.state = 'closed')
BEGIN SELECT RAISE(ABORT, 'state_machine: the month is closed; reopen it to change its records'); END;

CREATE TRIGGER invoice_supplier_bill_month_open
BEFORE INSERT ON invoice_supplier_bill
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT EXISTS (SELECT 1 FROM invoice_supplier_bill WHERE id = NEW.id)
  AND EXISTS (SELECT 1 FROM invoice_month_close_state AS s
    WHERE s.branch_id = NEW.branch_id AND s.month = substr(NEW.billed_on, 1, 7) AND s.state = 'closed')
BEGIN SELECT RAISE(ABORT, 'state_machine: the month is closed; reopen it to change its records'); END;

CREATE TRIGGER invoice_supplier_bill_void_month_open
BEFORE UPDATE ON invoice_supplier_bill
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND EXISTS (SELECT 1 FROM invoice_month_close_state AS s
    WHERE s.branch_id = OLD.branch_id AND s.month = substr(OLD.billed_on, 1, 7) AND s.state = 'closed')
BEGIN SELECT RAISE(ABORT, 'state_machine: the month is closed; reopen it to change its records'); END;

CREATE TRIGGER invoice_supplier_payment_month_open
BEFORE INSERT ON invoice_supplier_payment
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT EXISTS (SELECT 1 FROM invoice_supplier_payment WHERE id = NEW.id)
  AND EXISTS (SELECT 1 FROM invoice_supplier_bill AS b
    JOIN invoice_month_close_state AS s ON s.branch_id = b.branch_id
      AND s.month = substr(NEW.paid_on, 1, 7) AND s.state = 'closed'
    WHERE b.id = NEW.bill_id)
BEGIN SELECT RAISE(ABORT, 'state_machine: the month is closed; reopen it to change its records'); END;

CREATE TRIGGER invoice_supplier_payment_void_month_open
BEFORE UPDATE ON invoice_supplier_payment
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND EXISTS (SELECT 1 FROM invoice_supplier_bill AS b
    JOIN invoice_month_close_state AS s ON s.branch_id = b.branch_id
      AND s.month = substr(OLD.paid_on, 1, 7) AND s.state = 'closed'
    WHERE b.id = OLD.bill_id)
BEGIN SELECT RAISE(ABORT, 'state_machine: the month is closed; reopen it to change its records'); END;

CREATE TRIGGER invoice_refund_payout_month_open
BEFORE UPDATE OF state ON invoice_refund_request
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NEW.state = 'paid_out' AND OLD.state IS NOT 'paid_out'
  AND EXISTS (SELECT 1 FROM issued_invoice AS i
    JOIN invoice_month_close_state AS s ON s.branch_id = i.branch_id
      AND s.month = substr(NEW.paid_out_on, 1, 7) AND s.state = 'closed'
    WHERE i.id = NEW.invoice_id)
BEGIN SELECT RAISE(ABORT, 'state_machine: the month is closed; reopen it to change its records'); END;

CREATE TRIGGER invoice_monthly_close_draft_month_open
BEFORE INSERT ON invoice_monthly_close_draft
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT EXISTS (SELECT 1 FROM invoice_monthly_close_draft WHERE id = NEW.id)
  AND EXISTS (SELECT 1 FROM invoice_month_close_state AS s
    WHERE s.branch_id = NEW.branch_id AND s.month = NEW.month AND s.state = 'closed')
BEGIN SELECT RAISE(ABORT, 'state_machine: the month is closed; reopen it to change its records'); END;

CREATE TRIGGER invoice_monthly_close_review_month_open
BEFORE INSERT ON invoice_monthly_close_review
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT EXISTS (SELECT 1 FROM invoice_monthly_close_review WHERE id = NEW.id)
  AND EXISTS (SELECT 1 FROM invoice_monthly_close_draft AS d
    JOIN invoice_month_close_state AS s ON s.branch_id = d.branch_id
      AND s.month = d.month AND s.state = 'closed'
    WHERE d.id = NEW.draft_id)
BEGIN SELECT RAISE(ABORT, 'state_machine: the month is closed; reopen it to change its records'); END;

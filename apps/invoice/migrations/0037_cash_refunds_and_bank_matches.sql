-- Cash refunds in the cash close (finance-platform FD-5) and bank statement
-- line matching (SM-11). Fixtures bypass the triggers only through
-- invoice_state_fixture (0032).

-- The refunds paid out in cash from the portal, by the invoice's branch and the
-- payout date.
CREATE VIEW invoice_cash_refund_day AS
SELECT i.branch_id, r.paid_out_on AS day, COUNT(*) AS refund_count,
  SUM(r.amount_paise) AS refunds_paise
FROM invoice_refund_request AS r
JOIN issued_invoice AS i ON i.id = r.invoice_id
WHERE r.state = 'paid_out' AND r.paid_out_method = 'cash'
GROUP BY i.branch_id, r.paid_out_on;

-- FD-5 1. A cash count names at least the day's recorded cash refunds.
CREATE TRIGGER invoice_cash_close_draft_refunds_counted
BEFORE INSERT ON invoice_cash_close_draft
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT EXISTS (SELECT 1 FROM invoice_cash_close_draft WHERE id = NEW.id)
  AND NEW.refunds_paise < COALESCE((SELECT refunds_paise FROM invoice_cash_refund_day
    WHERE branch_id = NEW.branch_id AND day = NEW.day), 0)
BEGIN
  SELECT RAISE(ABORT, 'state_machine: the count''s cash refunds are less than the refunds the portal paid out in cash that day');
END;

-- FD-5 2. An approval needs the same: a refund paid out in cash after the count
--    sends the day back to be counted again.
CREATE TRIGGER invoice_cash_close_approval_refunds_counted
BEFORE INSERT ON invoice_cash_close_approval
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT EXISTS (SELECT 1 FROM invoice_cash_close_approval WHERE draft_id = NEW.draft_id)
  AND EXISTS (SELECT 1 FROM invoice_cash_close_draft AS d
    WHERE d.id = NEW.draft_id
      AND d.refunds_paise < COALESCE((SELECT refunds_paise FROM invoice_cash_refund_day AS x
        WHERE x.branch_id = d.branch_id AND x.day = d.day), 0))
BEGIN
  SELECT RAISE(ABORT, 'state_machine: refunds were paid out in cash after this count; count the day again');
END;

-- FD-5 3. A cash payout fits the day's approved count, if there is one: the
--    approved latest revision must already include it among its cash refunds.
CREATE TRIGGER invoice_refund_cash_payout_counted
BEFORE UPDATE OF state ON invoice_refund_request
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NEW.state = 'paid_out' AND OLD.state <> 'paid_out' AND NEW.paid_out_method = 'cash'
  AND EXISTS (SELECT 1 FROM invoice_cash_close_draft AS d
    JOIN invoice_cash_close_approval AS a ON a.draft_id = d.id
    JOIN issued_invoice AS i ON i.id = NEW.invoice_id AND i.branch_id = d.branch_id
    WHERE d.day = NEW.paid_out_on
      AND d.revision = (SELECT MAX(x.revision) FROM invoice_cash_close_draft AS x
        WHERE x.source = d.source AND x.branch_id = d.branch_id AND x.day = d.day)
      AND d.refunds_paise < NEW.amount_paise + COALESCE((SELECT refunds_paise
        FROM invoice_cash_refund_day AS y WHERE y.branch_id = d.branch_id AND y.day = d.day), 0))
BEGIN
  SELECT RAISE(ABORT, 'state_machine: the day''s approved cash count doesn''t include this refund; count the day again first');
END;

-- SM-11. A bank statement line is matched to what it records: a bank credit
-- for a cash deposit, or a debit for a supplier payment or a refund paid out
-- by bank. `unmatched` → `matched` → `unmatched` (with a reason) …; the state of
-- a line is its active match. Matches are never deleted and only end once.
CREATE TABLE invoice_statement_match (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(id) = 36),
  branch_id TEXT NOT NULL,
  account TEXT NOT NULL,
  reference TEXT NOT NULL,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('cash_deposit', 'supplier_payment', 'refund_payout')),
  target_id TEXT NOT NULL CHECK (length(target_id) BETWEEN 1 AND 64),
  matched_by TEXT NOT NULL,
  matched_at INTEGER NOT NULL CHECK (matched_at >= 0),
  unmatched_by TEXT,
  unmatched_at INTEGER,
  unmatch_reason TEXT,
  FOREIGN KEY (branch_id, account, reference)
    REFERENCES invoice_statement_entry (branch_id, account, reference) ON DELETE RESTRICT,
  CHECK ((unmatched_by IS NULL AND unmatched_at IS NULL AND unmatch_reason IS NULL)
    OR (unmatched_by IS NOT NULL AND unmatched_at IS NOT NULL AND unmatched_at >= matched_at
      AND unmatch_reason IS NOT NULL AND length(trim(unmatch_reason)) BETWEEN 1 AND 500))
) STRICT;
CREATE UNIQUE INDEX invoice_statement_match_active_line
  ON invoice_statement_match (branch_id, account, reference) WHERE unmatched_at IS NULL;
CREATE UNIQUE INDEX invoice_statement_match_active_target
  ON invoice_statement_match (target_kind, target_id) WHERE unmatched_at IS NULL;
CREATE INDEX invoice_statement_match_line_history
  ON invoice_statement_match (branch_id, account, reference, matched_at DESC);

-- What a statement line can be matched to: active records of the branch, of
-- the line's direction and amount, dated on or before the line's posting.
-- `cash_day` is a deposit's cash-close day; `source` is the billing source
-- where the record has one.
CREATE VIEW invoice_statement_match_target AS
SELECT 'cash_deposit' AS target_kind, CAST(e.id AS TEXT) AS target_id, e.branch_id,
  'credit' AS direction, e.amount_paise, e.credited_on AS dated_on, e.reference AS label,
  e.day AS cash_day, e.source
FROM invoice_cash_deposit_evidence AS e WHERE e.voided_at IS NULL
UNION ALL
SELECT 'supplier_payment', p.id, b.branch_id, 'debit', p.amount_paise, p.paid_on,
  b.supplier || ' · ' || b.bill_number, NULL, b.source
FROM invoice_supplier_payment AS p JOIN invoice_supplier_bill AS b ON b.id = p.bill_id
WHERE p.voided_at IS NULL AND p.method <> 'cash'
UNION ALL
SELECT 'refund_payout', r.id, i.branch_id, 'debit', r.amount_paise, r.paid_out_on,
  'Refund · ' || i.invoice_number, NULL, NULL
FROM invoice_refund_request AS r JOIN issued_invoice AS i ON i.id = r.invoice_id
WHERE r.state = 'paid_out' AND r.paid_out_method <> 'cash';

-- A match is made by the branch Owner or Manager, to a target that fits the
-- line, outside a closed month.
CREATE TRIGGER invoice_statement_match_valid
BEFORE INSERT ON invoice_statement_match
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT (
    NEW.unmatched_at IS NULL
    AND EXISTS (SELECT 1 FROM invoice_effective_grant AS g
      WHERE g.email = NEW.matched_by AND g.branch_id = NEW.branch_id AND g.role IN ('owner', 'manager'))
    AND EXISTS (SELECT 1 FROM invoice_statement_entry AS s
      JOIN invoice_statement_match_target AS t ON t.target_kind = NEW.target_kind
        AND t.target_id = NEW.target_id AND t.branch_id = s.branch_id
        AND t.direction = s.direction AND t.amount_paise = s.amount_paise
        AND t.dated_on <= s.posted_on
      WHERE s.branch_id = NEW.branch_id AND s.account = NEW.account AND s.reference = NEW.reference)
  )
BEGIN
  SELECT RAISE(ABORT, 'state_machine: a statement line is matched by the branch Owner or Manager to an active record of its branch with its direction and amount, dated on or before it');
END;
CREATE TRIGGER invoice_statement_match_month_open
BEFORE INSERT ON invoice_statement_match
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND EXISTS (SELECT 1 FROM invoice_statement_entry AS s
    JOIN invoice_month_close_state AS c ON c.branch_id = s.branch_id
      AND c.month = substr(s.posted_on, 1, 7) AND c.state = 'closed'
    WHERE s.branch_id = NEW.branch_id AND s.account = NEW.account AND s.reference = NEW.reference)
BEGIN
  SELECT RAISE(ABORT, 'state_machine: the month is closed; reopen it to change its records');
END;

-- Ending a match is the only change: once, by the branch Owner or Manager,
-- with a reason, outside a closed month. Nothing else changes; nothing is deleted.
CREATE TRIGGER invoice_statement_match_ends_once
BEFORE UPDATE ON invoice_statement_match
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT (
    OLD.unmatched_at IS NULL AND NEW.unmatched_at IS NOT NULL
    AND NEW.id IS OLD.id AND NEW.branch_id IS OLD.branch_id AND NEW.account IS OLD.account
    AND NEW.reference IS OLD.reference AND NEW.target_kind IS OLD.target_kind
    AND NEW.target_id IS OLD.target_id AND NEW.matched_by IS OLD.matched_by
    AND NEW.matched_at IS OLD.matched_at
    AND EXISTS (SELECT 1 FROM invoice_effective_grant AS g
      WHERE g.email = NEW.unmatched_by AND g.branch_id = NEW.branch_id AND g.role IN ('owner', 'manager'))
    AND NOT EXISTS (SELECT 1 FROM invoice_statement_entry AS s
      JOIN invoice_month_close_state AS c ON c.branch_id = s.branch_id
        AND c.month = substr(s.posted_on, 1, 7) AND c.state = 'closed'
      WHERE s.branch_id = OLD.branch_id AND s.account = OLD.account AND s.reference = OLD.reference)
  )
BEGIN
  SELECT RAISE(ABORT, 'state_machine: a statement match only ends, once, with a reason, by the branch Owner or Manager, outside a closed month');
END;
CREATE TRIGGER invoice_statement_match_kept BEFORE DELETE ON invoice_statement_match
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: statement matches are kept'); END;

-- A matched record can't be voided: unmatch the statement line first.
CREATE TRIGGER invoice_cash_deposit_void_unmatched
BEFORE UPDATE OF voided_at ON invoice_cash_deposit_evidence
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND OLD.voided_at IS NULL AND NEW.voided_at IS NOT NULL
  AND EXISTS (SELECT 1 FROM invoice_statement_match WHERE target_kind = 'cash_deposit'
    AND target_id = CAST(OLD.id AS TEXT) AND unmatched_at IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'state_machine: this deposit is matched to a bank statement line; unmatch it first');
END;
CREATE TRIGGER invoice_supplier_payment_void_unmatched
BEFORE UPDATE OF voided_at ON invoice_supplier_payment
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND OLD.voided_at IS NULL AND NEW.voided_at IS NOT NULL
  AND EXISTS (SELECT 1 FROM invoice_statement_match WHERE target_kind = 'supplier_payment'
    AND target_id = OLD.id AND unmatched_at IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'state_machine: this payment is matched to a bank statement line; unmatch it first');
END;

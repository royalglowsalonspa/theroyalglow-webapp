-- Books balances brought forward, GST paid, and two more audited exports
-- (finance-platform SM-12, FD-6, FD-11). Fixtures bypass the triggers only
-- through invoice_state_fixture (0032).

-- A split payment's two tenders, copied from the invoice record at ingest, so
-- the books can sum cash and bank receipts in D1 instead of reading every
-- record from R2. Invoices ingested earlier are indexed the first time the
-- books read them (src/books-store.ts). The record is the source; these rows
-- only copy it, so they never change.
CREATE TABLE invoice_payment_tender (
  invoice_id TEXT NOT NULL REFERENCES issued_invoice(id) ON DELETE RESTRICT,
  position INTEGER NOT NULL CHECK (position IN (0, 1)),
  method TEXT NOT NULL CHECK (method IN ('cash', 'upi', 'card')),
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  PRIMARY KEY (invoice_id, position)
) STRICT;

-- Saved only for an invoice recorded as split: first the invoice's own
-- payment method, then a different one, together its total.
CREATE TRIGGER invoice_payment_tender_pair
BEFORE INSERT ON invoice_payment_tender
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT EXISTS (SELECT 1 FROM invoice_payment_tender
    WHERE invoice_id = NEW.invoice_id AND position = NEW.position)
  AND (
    NOT EXISTS (SELECT 1 FROM invoice_register_fact AS f
      WHERE f.invoice_id = NEW.invoice_id AND f.has_split_payment = 1
        AND (NEW.position = 1 OR f.payment_method = NEW.method))
    OR (NEW.position = 1 AND NOT EXISTS (SELECT 1 FROM invoice_payment_tender AS t
      JOIN issued_invoice AS i ON i.id = t.invoice_id
      WHERE t.invoice_id = NEW.invoice_id AND t.position = 0 AND t.method <> NEW.method
        AND t.amount_paise + NEW.amount_paise = i.total_paise))
  )
BEGIN
  SELECT RAISE(ABORT, 'state_machine: a split payment is saved as its two tenders: the invoice''s own method first, then a different one, adding up to its total');
END;
CREATE TRIGGER invoice_payment_tender_fixed BEFORE UPDATE ON invoice_payment_tender
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: saved tenders never change'); END;
CREATE TRIGGER invoice_payment_tender_kept BEFORE DELETE ON invoice_payment_tender
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: saved tenders are kept'); END;

-- GST paid to the government: a manual entry may debit output CGST and SGST
-- (Dr 2100, Dr 2110, Cr 1010), never credit them. Output GST still arises
-- only from tax documents (FD-1); only a reversal of a payment credits it back.
DROP TRIGGER invoice_ledger_account_fixed;
ALTER TABLE invoice_ledger_account ADD COLUMN manual_debit INTEGER NOT NULL DEFAULT 0
  CHECK (manual_debit IN (0, 1));
UPDATE invoice_ledger_account SET manual_debit = 1 WHERE code IN ('2100', '2110');
CREATE TRIGGER invoice_ledger_account_fixed BEFORE UPDATE ON invoice_ledger_account
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: the chart of accounts changes only by migration'); END;

DROP TRIGGER invoice_journal_entry_valid;
CREATE TRIGGER invoice_journal_entry_valid
BEFORE INSERT ON invoice_journal_entry
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT EXISTS (SELECT 1 FROM invoice_journal_entry WHERE id = NEW.id)
  AND (
    NOT EXISTS (SELECT 1 FROM invoice_effective_grant AS g
      WHERE g.email = NEW.created_by AND g.branch_id = NEW.branch_id AND g.role = 'owner')
    OR EXISTS (SELECT 1 FROM json_each(NEW.lines) AS l
      WHERE json_type(l.value) IS NOT 'object'
        OR json_type(l.value, '$.debit') IS NOT 'integer'
        OR json_type(l.value, '$.credit') IS NOT 'integer'
        OR l.value ->> '$.debit' < 0 OR l.value ->> '$.credit' < 0
        OR (l.value ->> '$.debit' > 0) + (l.value ->> '$.credit' > 0) <> 1
        OR NOT EXISTS (SELECT 1 FROM invoice_ledger_account AS a
          WHERE a.code = l.value ->> '$.account'
            AND (a.manual = 1 OR (a.manual_debit = 1
              AND (l.value ->> '$.credit' = 0 OR NEW.reverses_id IS NOT NULL)))))
    OR (SELECT SUM(l.value ->> '$.debit') FROM json_each(NEW.lines) AS l)
      IS NOT (SELECT SUM(l.value ->> '$.credit') FROM json_each(NEW.lines) AS l)
  )
BEGIN
  SELECT RAISE(ABORT, 'state_machine: a journal entry is posted by the branch Owner, with 2 to 20 lines on accounts open to manual entries (output GST only as a debit, for tax paid), each a debit or a credit in whole paise, and its debits equal its credits');
END;

-- Two more audited downloads: a branch's month journal (journal_csv) and one
-- GSTIN's GSTR-3B summary (gstr3b_csv). SQLite can't widen a CHECK in place,
-- so the table is rebuilt with every record, as 0036 did for the close
-- downloads (no table references it; DROP TABLE fires no row triggers).
CREATE TABLE invoice_report_export_next (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(id) = 36),
  actor_email TEXT NOT NULL,
  source TEXT NOT NULL,
  report_kind TEXT NOT NULL CHECK (report_kind IN ('credit_note', 'gstr1_json', 'gstr1_csv',
    'journal_csv', 'gstr3b_csv')),
  month TEXT NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'
    AND substr(month, 1, 4) <> '0000' AND substr(month, 6, 2) BETWEEN '01' AND '12'),
  branch_id TEXT,
  gstin TEXT CHECK (gstin IS NULL OR length(gstin) = 15),
  generated_at INTEGER NOT NULL CHECK (generated_at >= 0),
  document_count INTEGER NOT NULL CHECK (document_count >= 0),
  -- Lines of the file: credited lines for the register, table rows for the
  -- returns, journal lines for the journal.
  row_count INTEGER NOT NULL CHECK (row_count >= 0),
  total_paise INTEGER NOT NULL CHECK (total_paise >= 0),
  content_sha256 TEXT NOT NULL
    CHECK (length(content_sha256) = 64 AND content_sha256 NOT GLOB '*[^0-9a-f]*'),
  schema_version INTEGER NOT NULL CHECK (schema_version > 0),
  CHECK (report_kind <> 'credit_note' OR row_count >= document_count),
  CHECK ((report_kind IN ('gstr1_json', 'gstr1_csv', 'gstr3b_csv'))
    = (gstin IS NOT NULL AND branch_id IS NULL)),
  CHECK (report_kind <> 'journal_csv' OR (branch_id IS NOT NULL AND gstin IS NULL))
) STRICT;
INSERT INTO invoice_report_export_next (id, actor_email, source, report_kind, month, branch_id,
  gstin, generated_at, document_count, row_count, total_paise, content_sha256, schema_version)
SELECT id, actor_email, source, report_kind, month, branch_id, gstin, generated_at,
  document_count, row_count, total_paise, content_sha256, schema_version
FROM invoice_report_export ORDER BY rowid;
DROP TABLE invoice_report_export;
ALTER TABLE invoice_report_export_next RENAME TO invoice_report_export;
CREATE INDEX invoice_report_export_month ON invoice_report_export (month, branch_id, generated_at DESC);
CREATE TRIGGER invoice_report_export_fixed BEFORE UPDATE ON invoice_report_export
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: export records never change'); END;
CREATE TRIGGER invoice_report_export_kept BEFORE DELETE ON invoice_report_export
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: export records are kept'); END;

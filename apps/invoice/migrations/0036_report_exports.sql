-- Every CA download of a finance report is recorded, like the invoice and
-- line-tax registers (invoice_register_export), with a hash of the exact file
-- served. invoice_register_export keeps its own reports; newer reports are
-- recorded here. Records never change and are kept (finance-platform SM-10).
CREATE TABLE invoice_report_export (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(id) = 36),
  actor_email TEXT NOT NULL,
  source TEXT NOT NULL,
  -- credit_note: the CA's credit-note register; gstr1_json / gstr1_csv: one
  -- GSTIN's GSTR-1 (the JSON, and the working papers).
  report_kind TEXT NOT NULL CHECK (report_kind IN ('credit_note', 'gstr1_json', 'gstr1_csv')),
  month TEXT NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'
    AND substr(month, 1, 4) <> '0000' AND substr(month, 6, 2) BETWEEN '01' AND '12'),
  -- NULL: every branch the actor could read when downloading (a GSTR-1 covers
  -- every branch that issued under its GSTIN, all of which the actor held).
  branch_id TEXT,
  gstin TEXT CHECK (gstin IS NULL OR length(gstin) = 15),
  generated_at INTEGER NOT NULL CHECK (generated_at >= 0),
  document_count INTEGER NOT NULL CHECK (document_count >= 0),
  -- Lines of the file: credited lines for the register, table rows for GSTR-1.
  row_count INTEGER NOT NULL CHECK (row_count >= 0),
  total_paise INTEGER NOT NULL CHECK (total_paise >= 0),
  content_sha256 TEXT NOT NULL
    CHECK (length(content_sha256) = 64 AND content_sha256 NOT GLOB '*[^0-9a-f]*'),
  schema_version INTEGER NOT NULL CHECK (schema_version > 0),
  CHECK (report_kind <> 'credit_note' OR row_count >= document_count),
  CHECK ((report_kind IN ('gstr1_json', 'gstr1_csv')) = (gstin IS NOT NULL AND branch_id IS NULL))
) STRICT;
CREATE INDEX invoice_report_export_month ON invoice_report_export (month, branch_id, generated_at DESC);
CREATE TRIGGER invoice_report_export_fixed BEFORE UPDATE ON invoice_report_export
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: export records never change'); END;
CREATE TRIGGER invoice_report_export_kept BEFORE DELETE ON invoice_report_export
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: export records are kept'); END;

-- A close draft now freezes the month's credit-note register too; its
-- download is recorded like the others. SQLite can't widen a CHECK in place,
-- so the table is rebuilt with every record (no table references it).
CREATE TABLE invoice_monthly_close_download_next (
  id TEXT PRIMARY KEY NOT NULL,
  draft_id TEXT NOT NULL REFERENCES invoice_monthly_close_draft(id),
  actor_email TEXT NOT NULL,
  file TEXT NOT NULL CHECK (file IN ('package.json', 'invoice-register.csv',
    'line-tax-register.csv', 'credit-note-register.csv')),
  downloaded_at INTEGER NOT NULL CHECK (downloaded_at >= 0)
) STRICT;
INSERT INTO invoice_monthly_close_download_next (id, draft_id, actor_email, file, downloaded_at)
SELECT id, draft_id, actor_email, file, downloaded_at FROM invoice_monthly_close_download
ORDER BY rowid;
DROP TABLE invoice_monthly_close_download;
ALTER TABLE invoice_monthly_close_download_next RENAME TO invoice_monthly_close_download;
CREATE INDEX invoice_monthly_close_download_draft
  ON invoice_monthly_close_download (draft_id, downloaded_at DESC);
CREATE TRIGGER invoice_monthly_close_download_fixed BEFORE UPDATE ON invoice_monthly_close_download
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: download records never change'); END;
CREATE TRIGGER invoice_monthly_close_download_kept BEFORE DELETE ON invoice_monthly_close_download
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: download records are kept'); END;

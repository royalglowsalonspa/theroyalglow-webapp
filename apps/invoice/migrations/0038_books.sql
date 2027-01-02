-- Books (finance-platform SM-12, FD-6). The journal is derived from the
-- documents at read time (src/books-ledger.ts); only manual entries are
-- stored. A manual entry is posted once and never changed: a correction is a
-- reversing entry. Fixtures bypass the triggers only through
-- invoice_state_fixture (0032).

-- The chart of accounts. `manual` = 0 marks accounts only documents post to:
-- output GST comes only from tax documents Neon issued (FD-1), and revenue and
-- sales returns only from invoices and credit notes.
CREATE TABLE invoice_ledger_account (
  code TEXT PRIMARY KEY NOT NULL CHECK (length(code) = 4 AND code NOT GLOB '*[^0-9]*'),
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 60),
  kind TEXT NOT NULL CHECK (kind IN ('asset', 'liability', 'equity', 'income', 'expense')),
  manual INTEGER NOT NULL CHECK (manual IN (0, 1))
) STRICT;
INSERT INTO invoice_ledger_account (code, name, kind, manual) VALUES
  ('1000', 'Cash in drawer', 'asset', 1),
  ('1010', 'Bank and payment providers', 'asset', 1),
  ('1200', 'Input GST', 'asset', 1),
  ('1900', 'Other assets', 'asset', 1),
  ('2100', 'Output CGST', 'liability', 0),
  ('2110', 'Output SGST', 'liability', 0),
  ('2200', 'Supplier payables', 'liability', 1),
  ('2300', 'Refunds payable', 'liability', 1),
  ('2900', 'Other liabilities', 'liability', 1),
  ('3000', 'Owner''s capital', 'equity', 1),
  ('4000', 'Service revenue', 'income', 0),
  ('4100', 'Membership revenue', 'income', 0),
  ('4900', 'Sales returns', 'income', 0),
  ('4950', 'Cash over and short', 'income', 1),
  ('4990', 'Other income', 'income', 1),
  ('5000', 'Consumables', 'expense', 1),
  ('5100', 'Rent', 'expense', 1),
  ('5200', 'Utilities', 'expense', 1),
  ('5300', 'Salaries and wages', 'expense', 1),
  ('5400', 'Marketing', 'expense', 1),
  ('5900', 'Other expenses', 'expense', 1),
  ('5990', 'Rounding differences', 'expense', 1);
CREATE TRIGGER invoice_ledger_account_fixed BEFORE UPDATE ON invoice_ledger_account
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: the chart of accounts changes only by migration'); END;
CREATE TRIGGER invoice_ledger_account_kept BEFORE DELETE ON invoice_ledger_account
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: the chart of accounts changes only by migration'); END;

-- A manual entry: its lines as a JSON array of {account, debit, credit} in
-- whole paise, posted in one row so it is balanced the moment it exists.
-- `reverses_id` names the entry it reverses (checked by the trigger; no
-- foreign key, so a D1 export restores in row order).
CREATE TABLE invoice_journal_entry (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(id) = 36),
  branch_id TEXT NOT NULL REFERENCES invoice_access_branch(branch_id) ON DELETE RESTRICT,
  entry_date TEXT NOT NULL CHECK (date(entry_date, '+0 days') IS entry_date),
  memo TEXT NOT NULL CHECK (length(trim(memo)) BETWEEN 1 AND 300),
  lines TEXT NOT NULL CHECK (json_valid(lines) AND json_type(lines) = 'array'
    AND json_array_length(lines) BETWEEN 2 AND 20),
  reverses_id TEXT CHECK (reverses_id IS NULL OR length(reverses_id) = 36),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL CHECK (created_at >= 0)
) STRICT;
CREATE UNIQUE INDEX invoice_journal_entry_reversed_once
  ON invoice_journal_entry (reverses_id) WHERE reverses_id IS NOT NULL;
CREATE INDEX invoice_journal_entry_period ON invoice_journal_entry (branch_id, entry_date, created_at);

-- Posted by the branch Owner (the Developer included), balanced, each line a
-- debit or a credit on an account manual entries may use.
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
          WHERE a.code = l.value ->> '$.account' AND a.manual = 1))
    OR (SELECT SUM(l.value ->> '$.debit') FROM json_each(NEW.lines) AS l)
      IS NOT (SELECT SUM(l.value ->> '$.credit') FROM json_each(NEW.lines) AS l)
  )
BEGIN
  SELECT RAISE(ABORT, 'state_machine: a journal entry is posted by the branch Owner, with 2 to 20 lines on accounts open to manual entries, each a debit or a credit in whole paise, and its debits equal its credits');
END;

-- A reversal mirrors the entry it reverses, line for line, once, at its
-- branch, on or after its date. A reversal is not itself reversed: post a new
-- entry instead.
CREATE TRIGGER invoice_journal_entry_reversal
BEFORE INSERT ON invoice_journal_entry
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT EXISTS (SELECT 1 FROM invoice_journal_entry WHERE id = NEW.id)
  AND NEW.reverses_id IS NOT NULL
  AND (
    NOT EXISTS (SELECT 1 FROM invoice_journal_entry AS o
      WHERE o.id = NEW.reverses_id AND o.branch_id = NEW.branch_id
        AND o.reverses_id IS NULL AND o.entry_date <= NEW.entry_date
        AND json_array_length(o.lines) = json_array_length(NEW.lines))
    OR EXISTS (SELECT 1 FROM json_each(NEW.lines) AS n
      JOIN invoice_journal_entry AS o ON o.id = NEW.reverses_id
      JOIN json_each(o.lines) AS ol ON ol.key = n.key
      WHERE n.value ->> '$.account' IS NOT ol.value ->> '$.account'
        OR n.value ->> '$.debit' IS NOT ol.value ->> '$.credit'
        OR n.value ->> '$.credit' IS NOT ol.value ->> '$.debit')
  )
BEGIN
  SELECT RAISE(ABORT, 'state_machine: a reversing entry mirrors the entry it reverses, once, at its branch, on or after its date');
END;

CREATE TRIGGER invoice_journal_entry_month_open
BEFORE INSERT ON invoice_journal_entry
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT EXISTS (SELECT 1 FROM invoice_journal_entry WHERE id = NEW.id)
  AND EXISTS (SELECT 1 FROM invoice_month_close_state AS s
    WHERE s.branch_id = NEW.branch_id AND s.month = substr(NEW.entry_date, 1, 7) AND s.state = 'closed')
BEGIN SELECT RAISE(ABORT, 'state_machine: the month is closed; reopen it to change its records'); END;

CREATE TRIGGER invoice_journal_entry_fixed BEFORE UPDATE ON invoice_journal_entry
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: a journal entry never changes; reverse it instead'); END;
CREATE TRIGGER invoice_journal_entry_kept BEFORE DELETE ON invoice_journal_entry
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: journal entries are kept'); END;

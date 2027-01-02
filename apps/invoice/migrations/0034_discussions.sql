-- Discussions (finance-platform design SM-13): the Owner, Manager, Developer
-- and the branch's chartered accountant (CA) discuss a record or a general
-- topic of one branch. A thread is open or resolved; its state is the latest
-- status entry, and every entry (comment, resolved, reopened) is kept as
-- written. Triggers refuse anything the machine in src/state-machines.ts
-- doesn't list. Fixtures bypass them only through invoice_state_fixture (0032).

CREATE TABLE invoice_discussion_thread (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(id) = 36),
  branch_id TEXT NOT NULL REFERENCES invoice_access_branch(branch_id),
  subject_kind TEXT NOT NULL CHECK (subject_kind IN
    ('general', 'invoice', 'credit_note', 'refund_request', 'cash_day', 'supplier_bill', 'month')),
  subject_id TEXT NOT NULL CHECK (length(subject_id) BETWEEN 1 AND 80),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120 AND title = trim(title)),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  UNIQUE (branch_id, subject_kind, subject_id),
  -- A general topic is its own subject; a record has one thread per branch.
  CHECK (subject_kind <> 'general' OR subject_id = id),
  CHECK (subject_kind <> 'cash_day' OR date(subject_id, '+0 days') IS subject_id),
  CHECK (subject_kind <> 'month' OR (subject_id GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'
    AND substr(subject_id, 1, 4) <> '0000' AND substr(subject_id, 6, 2) BETWEEN '01' AND '12'))
) STRICT;
CREATE INDEX invoice_discussion_thread_branch ON invoice_discussion_thread (branch_id, created_at DESC);

CREATE TABLE invoice_discussion_entry (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(id) = 36),
  thread_id TEXT NOT NULL REFERENCES invoice_discussion_thread(id),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  kind TEXT NOT NULL CHECK (kind IN ('comment', 'resolved', 'reopened')),
  author_email TEXT NOT NULL,
  author_role TEXT NOT NULL CHECK (author_role IN ('owner', 'manager', 'accountant', 'developer')),
  body TEXT CHECK (body IS NULL OR (length(body) BETWEEN 1 AND 2000 AND length(trim(body)) > 0)),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  UNIQUE (thread_id, seq),
  CHECK (kind <> 'comment' OR body IS NOT NULL),
  CHECK (kind = 'comment' OR seq > 1)
) STRICT;
CREATE INDEX invoice_discussion_entry_thread ON invoice_discussion_entry (thread_id, seq);

-- A thread names a record of its branch, and its starter can see that branch.
CREATE TRIGGER invoice_discussion_thread_subject
BEFORE INSERT ON invoice_discussion_thread
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT EXISTS (SELECT 1 FROM invoice_discussion_thread WHERE id = NEW.id)
  AND NOT (
    EXISTS (SELECT 1 FROM invoice_effective_grant AS g
      WHERE g.email = NEW.created_by AND g.branch_id = NEW.branch_id)
    AND CASE NEW.subject_kind
      WHEN 'invoice' THEN EXISTS (SELECT 1 FROM issued_invoice AS i
        WHERE i.id = NEW.subject_id AND i.branch_id = NEW.branch_id)
      WHEN 'credit_note' THEN EXISTS (SELECT 1 FROM issued_credit_note AS cn
        WHERE cn.id = NEW.subject_id AND cn.branch_id = NEW.branch_id)
      WHEN 'refund_request' THEN EXISTS (SELECT 1 FROM invoice_refund_request AS r
        JOIN issued_invoice AS i ON i.id = r.invoice_id
        WHERE r.id = NEW.subject_id AND i.branch_id = NEW.branch_id)
      WHEN 'supplier_bill' THEN EXISTS (SELECT 1 FROM invoice_supplier_bill AS b
        WHERE b.id = NEW.subject_id AND b.branch_id = NEW.branch_id)
      ELSE 1 END
  )
BEGIN
  SELECT RAISE(ABORT, 'state_machine: a discussion names a record of a branch its starter can see');
END;

-- Entries come in order; the first is the starter's comment; a comment needs
-- an open thread, resolving an open one, reopening a resolved one. The author
-- can see the branch, and only the roster's Developer writes as the Developer.
CREATE TRIGGER invoice_discussion_entry_transition
BEFORE INSERT ON invoice_discussion_entry
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
  AND NOT EXISTS (SELECT 1 FROM invoice_discussion_entry WHERE id = NEW.id)
  AND NOT (
    NEW.seq = (SELECT COALESCE(MAX(e.seq), 0) + 1 FROM invoice_discussion_entry AS e
      WHERE e.thread_id = NEW.thread_id)
    AND EXISTS (SELECT 1 FROM invoice_discussion_thread AS t
      JOIN invoice_effective_grant AS g ON g.branch_id = t.branch_id AND g.email = NEW.author_email
      WHERE t.id = NEW.thread_id
        AND (NEW.seq > 1 OR (NEW.kind = 'comment' AND NEW.author_email = t.created_by))
        AND CASE NEW.author_role
          WHEN 'developer' THEN EXISTS (SELECT 1 FROM invoice_roster_state AS r
            WHERE r.id = 1 AND r.developer_email = NEW.author_email)
          ELSE g.role = NEW.author_role AND NOT EXISTS (SELECT 1 FROM invoice_roster_state AS r
            WHERE r.id = 1 AND r.developer_email = NEW.author_email) END)
    AND (NEW.seq = 1 OR CASE COALESCE((SELECT e.kind FROM invoice_discussion_entry AS e
        WHERE e.thread_id = NEW.thread_id AND e.kind IN ('resolved', 'reopened')
        ORDER BY e.seq DESC LIMIT 1), 'reopened')
      WHEN 'resolved' THEN NEW.kind = 'reopened'
      ELSE NEW.kind IN ('comment', 'resolved') END)
  )
BEGIN
  SELECT RAISE(ABORT, 'state_machine: discussion entry not allowed');
END;

CREATE TRIGGER invoice_discussion_thread_fixed BEFORE UPDATE ON invoice_discussion_thread
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: discussions never change'); END;
CREATE TRIGGER invoice_discussion_thread_kept BEFORE DELETE ON invoice_discussion_thread
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: discussions are kept'); END;
CREATE TRIGGER invoice_discussion_entry_fixed BEFORE UPDATE ON invoice_discussion_entry
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: discussion entries never change'); END;
CREATE TRIGGER invoice_discussion_entry_kept BEFORE DELETE ON invoice_discussion_entry
WHEN NOT EXISTS (SELECT 1 FROM invoice_state_fixture)
BEGIN SELECT RAISE(ABORT, 'state_machine: discussion entries are kept'); END;

-- Open until the latest status entry resolves it.
CREATE VIEW invoice_discussion_state AS
SELECT t.id AS thread_id, t.branch_id, t.subject_kind, t.subject_id, t.title,
  t.created_by, t.created_at,
  CASE (SELECT e.kind FROM invoice_discussion_entry AS e
    WHERE e.thread_id = t.id AND e.kind IN ('resolved', 'reopened')
    ORDER BY e.seq DESC LIMIT 1) WHEN 'resolved' THEN 'resolved' ELSE 'open' END AS state,
  (SELECT COUNT(*) FROM invoice_discussion_entry AS e
    WHERE e.thread_id = t.id AND e.kind = 'comment') AS comment_count,
  (SELECT MAX(e.created_at) FROM invoice_discussion_entry AS e
    WHERE e.thread_id = t.id) AS last_activity_at
FROM invoice_discussion_thread AS t;

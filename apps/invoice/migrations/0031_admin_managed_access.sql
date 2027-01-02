-- Admin owns invoice portal access (staff roster version 2). Each roster sets
-- every grant: branch Owners and Managers, chartered accountants, and the
-- Developer, who has owner-level access at every registered branch.
ALTER TABLE invoice_access_branch ADD COLUMN name TEXT;
ALTER TABLE invoice_roster_state ADD COLUMN developer_email TEXT;

DROP VIEW invoice_settlement_access;
DROP VIEW invoice_effective_grant;

-- One row per person and branch. The Developer's row replaces any grant they
-- also hold, so joins on this view never duplicate a result.
CREATE VIEW invoice_effective_grant AS
SELECT g.email, g.branch_id, g.role FROM invoice_grant AS g
JOIN invoice_access_branch AS b ON b.branch_id = g.branch_id
WHERE (g.role = 'accountant' OR EXISTS (
    SELECT 1 FROM invoice_staff_assignment AS s
    WHERE s.email = g.email AND s.branch_id = g.branch_id AND s.role = g.role
  ))
  AND g.email IS NOT (SELECT r.developer_email FROM invoice_roster_state AS r WHERE r.id = 1)
UNION ALL
SELECT r.developer_email, b.branch_id, 'owner'
FROM invoice_roster_state AS r CROSS JOIN invoice_access_branch AS b
WHERE r.id = 1 AND r.developer_email IS NOT NULL;

CREATE VIEW invoice_settlement_access AS
SELECT g.email, g.branch_id, g.role
FROM invoice_effective_grant AS g
WHERE g.role IN ('owner', 'manager') OR (
  g.role = 'accountant' AND EXISTS (
    SELECT 1 FROM invoice_accountant_settlement_grant AS s
    WHERE s.email = g.email AND s.branch_id = g.branch_id
  )
);

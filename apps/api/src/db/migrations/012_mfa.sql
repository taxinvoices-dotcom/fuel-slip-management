-- Up Migration

-- WHY: the last accepted time step stops the same six-digit code being used twice in that
-- 30 second window. A code that still verifies must be refused once it has been accepted.
ALTER TABLE users ADD COLUMN totp_last_step bigint;

-- WHY: each backup code is one row so a used code can be marked without deleting history.
-- The hash is the only stored form. The plain code is shown once and then discarded.
CREATE TABLE mfa_backup_code (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users (id),
  code_hash text NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- WHY: a challenge looks up the unused codes for one person. The partial index is that lookup.
CREATE INDEX mfa_backup_code_user_idx ON mfa_backup_code (user_id) WHERE used_at IS NULL;

ALTER TABLE mfa_backup_code OWNER TO fuel_migrator;

-- WHY: the API inserts codes at enrolment and marks one used at challenge. It does not delete
-- the row. A used code stays so the same code cannot be accepted again.
GRANT SELECT, INSERT, UPDATE ON TABLE mfa_backup_code TO fuel_app;

-- Down Migration

DROP TABLE mfa_backup_code;
ALTER TABLE users DROP COLUMN totp_last_step;

-- Up Migration

CREATE TABLE users (
  -- WHY: a uuid primary key can be created before insert, so a client retry does not need the database to hand the id back before the audit row is written.
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  -- WHY: citext plus a unique constraint means Ndabe@ and ndabe@ cannot both sign in. A case-sensitive unique index would allow both.
  email citext NOT NULL UNIQUE,
  phone text,
  role user_role NOT NULL,
  password_hash text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  must_change_password boolean NOT NULL DEFAULT true,
  notify_on_upload boolean NOT NULL DEFAULT true,
  totp_secret_enc text,
  totp_enabled boolean NOT NULL DEFAULT false,
  failed_attempts integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deactivated_at timestamptz
);

-- WHY: every change to a user stamps updated_at in the database. An application update that forgets the column would leave a lock or a role change looking older than it is.
CREATE TRIGGER users_set_updated_at
BEFORE UPDATE ON users
FOR EACH ROW
EXECUTE FUNCTION set_updated_at();

-- Down Migration

DROP TABLE users;

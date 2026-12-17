-- Up Migration

-- WHY: the admin user list is newest first and pages with a keyset on (created_at, id).
-- A missing index would sort the whole users table on every search.
CREATE INDEX users_list_idx ON users (created_at DESC, id DESC);

-- WHY: the admin vehicle list uses the same keyset shape. The registration index serves
-- plate lookup, not "newest vehicles".
CREATE INDEX vehicles_list_idx ON vehicles (created_at DESC, id DESC);

-- WHY: the submit form lists only active plates in alphabetical order. A partial index
-- keeps deactivated vehicles out of that scan.
CREATE INDEX vehicles_active_registration_idx ON vehicles (registration) WHERE is_active;

-- Down Migration

DROP INDEX vehicles_active_registration_idx;
DROP INDEX vehicles_list_idx;
DROP INDEX users_list_idx;

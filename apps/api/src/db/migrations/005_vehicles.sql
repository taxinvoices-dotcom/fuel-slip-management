-- Up Migration

CREATE TABLE vehicles (
  -- WHY: same reason as users.id. The id can be known before the row is committed.
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  registration text NOT NULL,
  description text,
  -- WHY: a null active flag would hide a vehicle from both the active list and the inactive list.
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- WHY: the stored plate is the comparison key. A value that still has spaces or lower case would slip past the trigger if that trigger were dropped.
  CONSTRAINT vehicles_registration_canonical CHECK (
    registration = upper(registration)
    AND registration !~ '[[:space:]]'
    AND length(registration) > 0
  )
);

-- WHY: the trigger stores the plate in one form before the check runs, so CA 123 and ca123 become the same vehicle.
CREATE TRIGGER vehicles_normalize_registration
BEFORE INSERT OR UPDATE OF registration ON vehicles
FOR EACH ROW
EXECUTE FUNCTION normalize_vehicle_registration();

-- WHY: two rows for one plate would split one bakkie's fuel across two vehicles in the totals.
CREATE UNIQUE INDEX vehicles_registration_key ON vehicles (registration);

-- Down Migration

DROP TABLE vehicles;

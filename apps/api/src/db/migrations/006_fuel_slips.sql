-- Up Migration

CREATE TABLE fuel_slips (
  -- WHY: the id is a uuid so the photo key and the audit row can cite the slip before the insert returns.
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- WHY: a slip with no driver cannot be limited to "my slips", and the foreign key keeps a deleted user from being required because users are deactivated instead.
  driver_id uuid NOT NULL REFERENCES users (id),
  -- WHY: the vehicle is optional. A driver can submit a slip before the plate is on the list, and the fuel total still includes it.
  vehicle_id uuid REFERENCES vehicles (id),
  fuel_type fuel_type NOT NULL,
  amount numeric(12, 2) NOT NULL,
  litres numeric(8, 2),
  slip_number text,
  slip_at timestamptz NOT NULL DEFAULT now(),
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  business_date date NOT NULL,
  -- WHY: the object key is how the API finds the private photo. Two slips cannot point at one object, or a voided slip and a new slip would share a file.
  photo_key text NOT NULL UNIQUE,
  photo_checksum char(64) NOT NULL,
  photo_bytes integer NOT NULL,
  status slip_status NOT NULL DEFAULT 'submitted',
  notes text,
  idempotency_key uuid NOT NULL,
  -- WHY: the reviewer stays a user row, so renaming that person does not erase who checked the slip.
  reviewed_by uuid REFERENCES users (id),
  reviewed_at timestamptz,
  voided_at timestamptz,
  -- WHY: two finance users can open the same slip. The version they read has to match the row, or the second save would overwrite the first correction.
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- WHY: zero or a negative amount is not a purchase, and a single slip over R100000 is rejected so a misplaced digit cannot distort the Engen comparison.
  CONSTRAINT fuel_slips_amount_range CHECK (amount > 0 AND amount <= 100000),
  -- WHY: litres may be omitted. A recorded quantity of zero or below is not fuel dispensed.
  CONSTRAINT fuel_slips_litres_positive CHECK (litres > 0),
  -- WHY: an empty object is not a photo. Finance would open a slip and have nothing to read.
  CONSTRAINT fuel_slips_photo_bytes_positive CHECK (photo_bytes > 0),
  -- WHY: a retry after a dropped signal sends the same idempotency key. The pair with the driver stops the second request from inserting a second slip.
  CONSTRAINT fuel_slips_driver_idempotency_key UNIQUE (driver_id, idempotency_key)
);

-- WHY: business_date is filled from slip_at in Africa/Johannesburg on insert and whenever the timestamp changes. The column stays a plain date so totals do not convert time zones on every row.
CREATE TRIGGER fuel_slips_set_business_date
BEFORE INSERT OR UPDATE OF slip_at ON fuel_slips
FOR EACH ROW
EXECUTE FUNCTION set_fuel_slip_business_date();

-- WHY: a correction must move updated_at even when the statement forgets the column.
CREATE TRIGGER fuel_slips_set_updated_at
BEFORE UPDATE ON fuel_slips
FOR EACH ROW
EXECUTE FUNCTION set_updated_at();

-- WHY: day, week, and month totals sum amount for a business date and fuel type, ignoring voided slips, and they still need the driver and vehicle in the same read.
CREATE INDEX fuel_slips_totals_idx
ON fuel_slips (business_date, fuel_type)
INCLUDE (amount, driver_id, vehicle_id)
WHERE voided_at IS NULL;

-- WHY: a driver's own list is keyset pagination on uploaded_at and id, filtered by that driver.
CREATE INDEX fuel_slips_driver_list_idx
ON fuel_slips (driver_id, uploaded_at DESC, id DESC);

-- WHY: finance opens the latest slips first, in the same uploaded_at and id order as the keyset.
CREATE INDEX fuel_slips_latest_idx
ON fuel_slips (uploaded_at DESC, id DESC);

-- WHY: filtering one vehicle's slips by day uses vehicle_id and business_date. Rows with no vehicle are left out of the index.
CREATE INDEX fuel_slips_vehicle_date_idx
ON fuel_slips (vehicle_id, business_date)
WHERE vehicle_id IS NOT NULL;

-- WHY: the same photo checksum on another slip is the duplicate-photo check.
CREATE INDEX fuel_slips_photo_checksum_idx
ON fuel_slips (photo_checksum);

-- WHY: a likely duplicate is the same driver, the same South African day, and the same amount.
CREATE INDEX fuel_slips_likely_duplicate_idx
ON fuel_slips (driver_id, business_date, amount);

-- WHY: search by amount is an equality lookup on the amount column.
CREATE INDEX fuel_slips_amount_idx
ON fuel_slips (amount);

-- WHY: the review queue is the slips still submitted, oldest upload first.
CREATE INDEX fuel_slips_review_queue_idx
ON fuel_slips (uploaded_at)
WHERE status = 'submitted';

-- Down Migration

DROP TABLE fuel_slips;

-- Up Migration

-- WHY: updated_at is the moment the row last changed. Leaving it to each query means one update will forget it and a correction will look older than the original.
CREATE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

-- WHY: a generated column cannot call AT TIME ZONE. PostgreSQL marks that expression STABLE, not IMMUTABLE, because the zone data can change, and a generated column allows only IMMUTABLE functions. A trigger stores the South African date at write time, so day, week, and month totals group on an indexed date. A slip at 22:30 UTC is 00:30 SAST the next morning and belongs to that next day.
CREATE FUNCTION set_fuel_slip_business_date() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.business_date = (NEW.slip_at AT TIME ZONE 'Africa/Johannesburg')::date;
  RETURN NEW;
END;
$$;

-- WHY: plates are compared across slips. Spaces and letter case would store CA 123 and ca123 as two vehicles.
CREATE FUNCTION normalize_vehicle_registration() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.registration = upper(regexp_replace(NEW.registration, '[[:space:]]', '', 'g'));
  RETURN NEW;
END;
$$;

-- WHY: the audit log is the history finance and an investigation rely on. A row trigger stops UPDATE and DELETE even for the table owner, so a compromised migration password cannot rewrite it.
CREATE FUNCTION reject_audit_log_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only';
END;
$$;

-- Down Migration

DROP FUNCTION reject_audit_log_change();
DROP FUNCTION normalize_vehicle_registration();
DROP FUNCTION set_fuel_slip_business_date();
DROP FUNCTION set_updated_at();

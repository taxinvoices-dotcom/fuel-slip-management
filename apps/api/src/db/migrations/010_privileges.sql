-- Up Migration

-- WHY: fuel_migrator owns the objects. The API role can be granted a short list of rights, and dropping a table is not on that list.
ALTER TABLE users OWNER TO fuel_migrator;
ALTER TABLE vehicles OWNER TO fuel_migrator;
ALTER TABLE fuel_slips OWNER TO fuel_migrator;
ALTER TABLE engen_credit OWNER TO fuel_migrator;
ALTER TABLE audit_log OWNER TO fuel_migrator;
ALTER TABLE notification_outbox OWNER TO fuel_migrator;

ALTER SEQUENCE audit_log_id_seq OWNER TO fuel_migrator;
ALTER SEQUENCE notification_outbox_id_seq OWNER TO fuel_migrator;

ALTER FUNCTION set_updated_at() OWNER TO fuel_migrator;
ALTER FUNCTION set_fuel_slip_business_date() OWNER TO fuel_migrator;
ALTER FUNCTION normalize_vehicle_registration() OWNER TO fuel_migrator;
ALTER FUNCTION reject_audit_log_change() OWNER TO fuel_migrator;

ALTER TYPE user_role OWNER TO fuel_migrator;
ALTER TYPE fuel_type OWNER TO fuel_migrator;
ALTER TYPE slip_status OWNER TO fuel_migrator;
ALTER TYPE credit_type OWNER TO fuel_migrator;

-- WHY: the API inserts slips that point at a user and a vehicle. The foreign key check requires REFERENCES, which SELECT does not include.
GRANT REFERENCES ON users, vehicles TO fuel_app;

-- WHY: fuel_app may record and correct working rows. It may not delete them. A void sets voided_at and leaves the row in place.
GRANT SELECT, INSERT, UPDATE ON users, vehicles, fuel_slips, engen_credit, notification_outbox TO fuel_app;

-- WHY: the audit log accepts new events only. UPDATE would let the API password rewrite who did what.
GRANT SELECT, INSERT ON audit_log TO fuel_app;

-- WHY: an insert into audit_log or the outbox takes the next id from a sequence. Without USAGE the insert fails before the row exists.
GRANT USAGE, SELECT ON SEQUENCE audit_log_id_seq, notification_outbox_id_seq TO fuel_app;

-- WHY: DELETE and TRUNCATE are taken away by name so a later GRANT ALL is not the quiet default for the API role.
REVOKE DELETE, TRUNCATE ON users, vehicles, fuel_slips, engen_credit, notification_outbox, audit_log FROM fuel_app;

GRANT USAGE ON SCHEMA public TO fuel_app;
GRANT USAGE, CREATE ON SCHEMA public TO fuel_migrator;

-- Down Migration

REVOKE CREATE, USAGE ON SCHEMA public FROM fuel_migrator;
REVOKE USAGE ON SCHEMA public FROM fuel_app;
REVOKE ALL PRIVILEGES ON SEQUENCE audit_log_id_seq, notification_outbox_id_seq FROM fuel_app;
REVOKE ALL PRIVILEGES ON TABLE users, vehicles, fuel_slips, engen_credit, notification_outbox, audit_log FROM fuel_app;
REASSIGN OWNED BY fuel_migrator TO CURRENT_USER;

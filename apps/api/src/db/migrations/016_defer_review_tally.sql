-- Up Migration

-- WHY: the immediate trigger locks the one tally row at the slip insert and holds that
-- lock through the audit row and the outbox row. A burst of uploads then queues on the
-- row for the rest of each transaction, and a waiter past statement_timeout is cancelled
-- with SQLSTATE 57014. Running the same function at commit keeps the count in the slip
-- transaction and holds the tally row only for the update itself.
DROP TRIGGER fuel_slips_review_tally ON fuel_slips;

CREATE CONSTRAINT TRIGGER fuel_slips_review_tally
AFTER INSERT OR DELETE OR UPDATE OF status, voided_at ON fuel_slips
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION maintain_fuel_slip_review_tally();

-- Down Migration

DROP TRIGGER fuel_slips_review_tally ON fuel_slips;

CREATE TRIGGER fuel_slips_review_tally
AFTER INSERT OR DELETE OR UPDATE OF status, voided_at ON fuel_slips
FOR EACH ROW
EXECUTE FUNCTION maintain_fuel_slip_review_tally();

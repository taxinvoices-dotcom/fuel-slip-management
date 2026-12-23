-- Up Migration

-- WHY: the review index can count the queue without visiting the heap, and that count
-- still read every submitted slip. On the 500,000-slip set every row is submitted, so
-- the count took 127 ms. The badge reads this one row instead. The trigger below
-- changes it in the same transaction as the slip, so a rolled-back upload does not
-- leave the badge one ahead.
CREATE TABLE fuel_slip_review_tally (
  id boolean PRIMARY KEY DEFAULT true,
  awaiting integer NOT NULL,
  CONSTRAINT fuel_slip_review_tally_one_row CHECK (id)
);

INSERT INTO fuel_slip_review_tally (awaiting)
SELECT count(*)::int
FROM fuel_slips
WHERE status = 'submitted' AND voided_at IS NULL;

ALTER TABLE fuel_slip_review_tally OWNER TO fuel_migrator;
GRANT SELECT ON fuel_slip_review_tally TO fuel_app;

-- WHY: fuel_app may not update the tally itself. The function runs as its owner, who
-- owns the row, and search_path is fixed so a later schema cannot substitute another table.
-- A slip counts as waiting only while it is submitted and not voided. Any other change
-- leaves the number alone.
CREATE FUNCTION maintain_fuel_slip_review_tally() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  was_waiting boolean;
  now_waiting boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'submitted' AND NEW.voided_at IS NULL THEN
      UPDATE fuel_slip_review_tally SET awaiting = awaiting + 1 WHERE id;
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.status = 'submitted' AND OLD.voided_at IS NULL THEN
      UPDATE fuel_slip_review_tally SET awaiting = awaiting - 1 WHERE id;
    END IF;
    RETURN OLD;
  END IF;
  was_waiting := OLD.status = 'submitted' AND OLD.voided_at IS NULL;
  now_waiting := NEW.status = 'submitted' AND NEW.voided_at IS NULL;
  IF was_waiting <> now_waiting THEN
    UPDATE fuel_slip_review_tally
    SET awaiting = awaiting + CASE WHEN now_waiting THEN 1 ELSE -1 END
    WHERE id;
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION maintain_fuel_slip_review_tally() OWNER TO fuel_migrator;

CREATE TRIGGER fuel_slips_review_tally
AFTER INSERT OR DELETE OR UPDATE OF status, voided_at ON fuel_slips
FOR EACH ROW
EXECUTE FUNCTION maintain_fuel_slip_review_tally();

-- Down Migration

DROP TRIGGER fuel_slips_review_tally ON fuel_slips;
DROP FUNCTION maintain_fuel_slip_review_tally();
DROP TABLE fuel_slip_review_tally;

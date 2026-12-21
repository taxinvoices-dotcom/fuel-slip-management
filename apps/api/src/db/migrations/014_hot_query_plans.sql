-- Up Migration

-- WHY: totals read amount and status, and they counted id. id and status were not in the
-- index, so every total was a bitmap heap scan. status is now included. The statements
-- count amount, which is NOT NULL and already included, so the scan can be index-only
-- after VACUUM sets the visibility map. The heap is what made a cold summary take 1.5 s.
DROP INDEX fuel_slips_totals_idx;
CREATE INDEX fuel_slips_totals_idx
ON fuel_slips (business_date, fuel_type)
INCLUDE (amount, driver_id, vehicle_id, status)
WHERE voided_at IS NULL;

-- WHY: the review count is status = submitted AND voided_at IS NULL. The old predicate
-- was only status = submitted, so voided_at was a heap check on every submitted row.
-- The planner then chose a sequential scan of all 500,000 slips and took about 300 ms.
-- The same predicate on the index makes that count index-only. uploaded_at stays the
-- key so the oldest waiting slip is still the first entry.
DROP INDEX fuel_slips_review_queue_idx;
CREATE INDEX fuel_slips_review_queue_idx
ON fuel_slips (uploaded_at)
WHERE status = 'submitted' AND voided_at IS NULL;

-- WHY: a vehicle search orders by uploaded_at and keeps 51 rows. The latest-slips index
-- walked every recent slip until it had found that vehicle, about 8,000 pages for 51 rows,
-- and took 80 ms. This index starts at the vehicle and returns those uploads directly.
-- Voided slips stay in it, because a search can ask to include them.
CREATE INDEX fuel_slips_vehicle_latest_idx
ON fuel_slips (vehicle_id, uploaded_at DESC, id DESC)
WHERE vehicle_id IS NOT NULL;

-- WHY: generate_series of a date parameter is priced at about 1000 rows. A 30-day chart
-- then costs enough to compile JIT, and compiling took longer than the index probes
-- (about 3.8 s cold, and previously 464 ms of which 449 ms was JIT). plpgsql is not
-- inlined, and ROWS 31 is a month, so the planner leaves JIT off. A SQL function would
-- be inlined and the estimate would go back to 1000.
CREATE FUNCTION fuel_slip_buckets(from_date date, to_date date, step interval)
RETURNS SETOF date
LANGUAGE plpgsql
STABLE
ROWS 31
AS $$
BEGIN
  RETURN QUERY
  SELECT gs.bucket::date
  FROM generate_series(from_date, to_date, step) AS gs(bucket);
END;
$$;

ALTER FUNCTION fuel_slip_buckets(date, date, interval) OWNER TO fuel_migrator;

-- WHY: the default vacuum scale waits until a fifth of this table has changed. On
-- 500,000 slips that is 100,000 row versions before the visibility map is refreshed,
-- and index-only scans then fall back to the heap. 0.05 vacuums at about 25,000
-- changes and 0.02 analyzes at about 10,000, so the map stays current.
ALTER TABLE fuel_slips SET (
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.02
);

-- WHY: the slowest and most frequent statements are read from this view. The server
-- must load the library (shared_preload_libraries) or this statement fails closed
-- rather than leaving the view missing.
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;

-- Down Migration

DROP EXTENSION IF EXISTS pg_stat_statements;
ALTER TABLE fuel_slips RESET (
  autovacuum_vacuum_scale_factor,
  autovacuum_analyze_scale_factor
);
DROP FUNCTION fuel_slip_buckets(date, date, interval);
DROP INDEX fuel_slips_vehicle_latest_idx;
DROP INDEX fuel_slips_review_queue_idx;
CREATE INDEX fuel_slips_review_queue_idx
ON fuel_slips (uploaded_at)
WHERE status = 'submitted';
DROP INDEX fuel_slips_totals_idx;
CREATE INDEX fuel_slips_totals_idx
ON fuel_slips (business_date, fuel_type)
INCLUDE (amount, driver_id, vehicle_id)
WHERE voided_at IS NULL;

-- WHY: the upload run must leave one row per idempotency key. Counting after the fact
-- catches a retry that stored a second slip, which a 201 response alone would hide.
-- Pass the UTC start of the run as started. Example:
--   psql "$DATABASE_URL" -v started='2027-01-02T04:00:00.000Z' -f scripts/load-verify.sql

SELECT count(*) AS slips_created
FROM fuel_slips
WHERE uploaded_at >= :'started'::timestamptz
  AND photo_key NOT LIKE 'perf/slips/%';

SELECT count(*) AS duplicate_idempotency_groups
FROM (
  SELECT idempotency_key
  FROM fuel_slips
  WHERE uploaded_at >= :'started'::timestamptz
  GROUP BY idempotency_key
  HAVING count(*) > 1
) AS duplicates;

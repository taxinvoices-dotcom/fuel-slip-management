# Performance

## Hot queries

`npm run db:explain` reads `DATABASE_URL` and explains the statements finance and drivers run: totals summary, totals for a day, a week, and a month, a 30-day series, search by date, driver, amount, and vehicle, a driver's own list, the review queue count, both duplicate checks, and the Engen credit summary.

It refuses `NODE_ENV=production` and any database URL that contains `prod`. It also refuses a database with fewer than 500,000 slips. Load that set with `npm run db:seed:perf` first.

The script runs `VACUUM (ANALYZE) fuel_slips`, then `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` twice for each query. The table is the second execution. Vacuum writes pages out, and the first execution pays to read them back. The second execution is the time the API sees once those pages are cached.

Columns are the query name, the plan type, the execution time in milliseconds, the rows scanned on `fuel_slips`, and shared buffers hit/read.

The process exits 1 when a plan contains `Seq Scan` or `Parallel Seq Scan` on `fuel_slips`, or when the recorded time is over that query's budget. Every budget in the script is 50 ms. The five totals queries also fail unless every scan of `fuel_slips` is an `Index Only Scan`.

The review badge does not count `fuel_slips` on each poll. An index-only count of this set still visited about 500,000 submitted rows and took 127 ms. `fuel_slip_review_tally` stores that count in one row. A trigger updates it in the same transaction as the slip insert, void, or status change, and it runs at commit so concurrent uploads do not hold that row for the rest of the transaction.

## Visibility map

An index-only scan answers from the index and does not fetch the table row. PostgreSQL still has to know that row is visible. The visibility map holds one bit per page. Vacuum sets the bit when every tuple on the page is visible to all current transactions. An index-only scan trusts the index only while that bit is set. When the bit is clear, the scan fetches the heap row, and the plan is no longer index-only in practice.

A table that was only loaded, or only analyzed, has an empty map. A covering index still visits the heap. That is why the explain script vacuums `fuel_slips` before it measures the totals. The totals index includes `amount`, `driver_id`, `vehicle_id`, and `status`, and the statements count `amount` rather than `id`, so the index holds every column those queries read. After vacuum, those scans can stay on the index.

## Autovacuum on fuel_slips

`fuel_slips` is configured with:

- `autovacuum_vacuum_scale_factor = 0.05`
- `autovacuum_analyze_scale_factor = 0.02`

The server default vacuum scale is 0.2. On 500,000 slips that waits for about 100,000 row changes before vacuum refreshes the visibility map, and totals fall back to the heap until then. A scale of 0.05 starts vacuum at about 25,000 changes. A scale of 0.02 starts analyze at about 10,000 changes, so the planner hears about new slips before a month of uploads has piled up. PostgreSQL still adds the default 50-row vacuum and analyze thresholds on top of those fractions.

## pg_stat_statements

Migration `014_hot_query_plans.sql` creates the extension. The server must be started with `shared_preload_libraries = pg_stat_statements`. The development compose file sets that flag. Production sets the same parameter and restarts before the migration runs. If the library is not loaded, creating the extension fails.

Ten slowest statements, by total execution time:

```sql
SELECT query,
       calls,
       round(total_exec_time::numeric, 2) AS total_ms,
       round(mean_exec_time::numeric, 2) AS mean_ms
FROM pg_stat_statements
ORDER BY total_exec_time DESC
LIMIT 10;
```

Ten most frequent statements:

```sql
SELECT query,
       calls,
       round(total_exec_time::numeric, 2) AS total_ms,
       round(mean_exec_time::numeric, 2) AS mean_ms
FROM pg_stat_statements
ORDER BY calls DESC
LIMIT 10;
```

Run both as a role with `pg_read_all_stats`, or as the database superuser. `fuel_app` does not read this view to serve slips.

## Production database parameters

Set these on the production database:

- `log_min_duration_statement = 200` in `postgresql.conf`. A statement slower than 200 ms is written to the server log. That is the same threshold the API uses for its slow-query warning.
- `idle_in_transaction_session_timeout = 10s` on `fuel_app`. A session that opens a transaction and then stops is ended. An abandoned transaction holds locks and blocks vacuum, and vacuum is what keeps the visibility map current.
- `lock_timeout = 3s` on `fuel_app`. A statement that waits longer than 3 seconds for a lock fails, instead of queueing drivers behind one correction.
- `statement_timeout = 5s` on `fuel_app`. A statement that runs longer than 5 seconds is cancelled. The API pool uses `DB_STATEMENT_TIMEOUT_MS`, which defaults to the same 5 seconds, so one total cannot keep a connection after the application has stopped waiting.

```sql
ALTER ROLE fuel_app SET lock_timeout = '3s';
ALTER ROLE fuel_app SET statement_timeout = '5s';
ALTER ROLE fuel_app SET idle_in_transaction_session_timeout = '10s';
```

## Connection budget

`DB_POOL_MAX` is the most connections one API process opens, and the most the worker opens. The default is 10.

`SHOW max_connections` on this database returns 100.

The rule is:

`(API instances × DB_POOL_MAX) + worker connections + 5 reserved for admin tools`

That sum must stay below `max_connections`. The five reserved connections are for psql, migrations, and `npm run db:explain`. A pool that uses every connection leaves those tools waiting until a session times out.

The worker opens one pool of `DB_POOL_MAX`, so its connection count is the same number as one API instance.

Worked example for 2 API instances and 1 worker, at the default of 10:

`(2 × 10) + 10 + 5 = 35`

35 is below the 100 connections this database allows. Adding an API instance, or raising `DB_POOL_MAX`, has to be checked against the same sum before it is deployed.

## Load run

Fill this in after a full run on the 500,000-slip database. Leave a cell blank until that run has finished. Do not copy a number from a smoke job into this table.

| Field                        | Value                          |
| ---------------------------- | ------------------------------ |
| Date                         | 2027-01-02                     |
| Machine                      | Windows laptop, Docker Desktop |
| Read p95                     | 187.14 ms                      |
| Read error rate              | 0.00%                          |
| Upload p95                   | 872.77 ms                      |
| Upload error rate            | 0.00%                          |
| Slips created                | 11821                          |
| Duplicate idempotency groups | 0                              |

The sustained read target is p95 under 300 ms and an error rate under 0.1%. The upload target is p95 under 2 seconds on a fast network. The PRD 10 second figure includes a poor mobile network and belongs to the field check.

Commands, in order:

1. `docker compose up -d`
2. `npm run db:migrate`
3. `npm run db:seed`
4. `npm run db:seed:perf -- 500000` (skip this if the performance set is already loaded; leave those rows in place)
5. `VACUUM (ANALYZE)` on `fuel_slips`. `seed-perf` and `load:setup` both run that vacuum. `ANALYZE` alone leaves the visibility map empty.
6. Start the API with `docker compose -f docker-compose.yml -f docker-compose.load.yml up -d --wait api`. The load overlay runs two API workers with `DB_POOL_MAX` 30 each.
7. `npm run load:setup`
8. Run `tests/load/read.js` and `tests/load/upload.js` with k6
9. `npm run load:verify`

The load scripts refuse a URL or database address that contains `prod` or `production`, and they refuse `NODE_ENV=production`.

`tests/load/results` holds the k6 summaries for the machine that ran them. Those files are not committed.

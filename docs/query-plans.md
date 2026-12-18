# Query plans

These plans were taken with EXPLAIN (ANALYZE, BUFFERS) after ANALYZE on 500000 fuel slips.
The slips are spread over about four years. Every row has voided_at null, so the partial totals index can cover the scan.
fuel_slips_totals_idx is (business_date, fuel_type) INCLUDE (amount, driver_id, vehicle_id) WHERE voided_at IS NULL.

## Summary windows

```
GroupAggregate  (cost=469.57..16053.84 rows=1 width=116) (actual time=34.747..34.752 rows=1 loops=1)
  Buffers: shared hit=642 read=92
  ->  Nested Loop Left Join  (cost=469.57..15464.18 rows=10254 width=10) (actual time=12.867..17.153 rows=10260 loops=1)
        Buffers: shared hit=642 read=92
        ->  Result  (cost=0.00..0.01 rows=1 width=0) (actual time=0.001..0.003 rows=1 loops=1)
        ->  Bitmap Heap Scan on fuel_slips slips  (cost=469.57..15361.63 rows=10254 width=10) (actual time=12.848..15.542 rows=10260 loops=1)
              Recheck Cond: ((business_date >= LEAST('2024-06-12'::date, (date_trunc('week'::text, ('2024-06-12'::date)::timestamp with time zone))::date, (date_trunc('month'::text, ('2024-06-12'::date)::timestamp with time zone))::date)) AND (business_date < GREATEST('2024-06-13'::date, ((date_trunc('week'::text, ('2024-06-12'::date)::timestamp with time zone))::date + 7), (((date_trunc('month'::text, ('2024-06-12'::date)::timestamp with time zone))::date + '1 mon'::interval))::date)) AND (voided_at IS NULL))
              Heap Blocks: exact=642
              Buffers: shared hit=642 read=92
              ->  Bitmap Index Scan on fuel_slips_totals_idx  (cost=0.00..467.01 rows=10254 width=0) (actual time=12.726..12.727 rows=10260 loops=1)
                    Index Cond: ((business_date >= LEAST('2024-06-12'::date, (date_trunc('week'::text, ('2024-06-12'::date)::timestamp with time zone))::date, (date_trunc('month'::text, ('2024-06-12'::date)::timestamp with time zone))::date)) AND (business_date < GREATEST('2024-06-13'::date, ((date_trunc('week'::text, ('2024-06-12'::date)::timestamp with time zone))::date + 7), (((date_trunc('month'::text, ('2024-06-12'::date)::timestamp with time zone))::date + '1 mon'::interval))::date)))
                    Buffers: shared read=92
Planning:
  Buffers: shared hit=30 read=2
Planning Time: 5.191 ms
Execution Time: 35.207 ms
```

## Week total, half-open range

```
Aggregate  (cost=6311.96..6311.97 rows=1 width=32) (actual time=1.399..1.400 rows=1 loops=1)
  Buffers: shared hit=428
  ->  Bitmap Heap Scan on fuel_slips  (cost=108.10..6306.18 rows=2310 width=6) (actual time=0.280..1.040 rows=2394 loops=1)
        Recheck Cond: ((business_date >= '2024-06-10'::date) AND (business_date < '2024-06-17'::date) AND (voided_at IS NULL))
        Heap Blocks: exact=405
        Buffers: shared hit=428
        ->  Bitmap Index Scan on fuel_slips_totals_idx  (cost=0.00..107.52 rows=2310 width=0) (actual time=0.231..0.231 rows=2394 loops=1)
              Index Cond: ((business_date >= '2024-06-10'::date) AND (business_date < '2024-06-17'::date))
              Buffers: shared hit=23
Planning:
  Buffers: shared hit=8 read=1
Planning Time: 0.373 ms
Execution Time: 1.440 ms
```

## Week total filtered by driver

```
Aggregate  (cost=3925.05..3925.06 rows=1 width=32) (actual time=2.300..2.302 rows=1 loops=1)
  Buffers: shared hit=2394 read=21
  ->  Index Scan using fuel_slips_likely_duplicate_idx on fuel_slips  (cost=0.42..3919.27 rows=2310 width=6) (actual time=0.060..1.982 rows=2394 loops=1)
        Index Cond: ((driver_id = '72b308b1-37de-4ba7-8c0a-f02bb707c3c8'::uuid) AND (business_date >= '2024-06-10'::date) AND (business_date < '2024-06-17'::date))
        Filter: (voided_at IS NULL)
        Buffers: shared hit=2394 read=21
Planning Time: 0.229 ms
Execution Time: 2.343 ms
```

## Month grouped by fuel type

```
HashAggregate  (cost=14977.06..14977.10 rows=2 width=68) (actual time=21.854..21.888 rows=2 loops=1)
  Group Key: fuel_type
  Batches: 1  Memory Usage: 24kB
  Buffers: shared hit=736 read=3
  ->  Bitmap Heap Scan on fuel_slips  (cost=469.53..14925.79 rows=10254 width=10) (actual time=0.853..12.700 rows=10260 loops=1)
        Recheck Cond: ((business_date >= '2024-06-01'::date) AND (business_date < '2024-07-01'::date) AND (voided_at IS NULL))
        Heap Blocks: exact=642
        Buffers: shared hit=734
        ->  Bitmap Index Scan on fuel_slips_totals_idx  (cost=0.00..466.96 rows=10254 width=0) (actual time=0.771..0.771 rows=10260 loops=1)
              Index Cond: ((business_date >= '2024-06-01'::date) AND (business_date < '2024-07-01'::date))
              Buffers: shared hit=92
Planning:
  Buffers: shared hit=34 read=1
Planning Time: 0.663 ms
Execution Time: 21.999 ms
```

The daily series below is one bitmap index scan of fuel_slips_totals_idx per day. The execution time includes JIT compilation; the 30 probes themselves are the nested loop.

## Daily series for 30 days

```
Sort  (cost=1233236.82..1233237.32 rows=200 width=44) (actual time=423.548..423.552 rows=30 loops=1)
  Sort Key: days.bucket
  Sort Method: quicksort  Memory: 26kB
  Buffers: shared hit=10410
  ->  HashAggregate  (cost=1233225.68..1233229.18 rows=200 width=44) (actual time=423.335..423.366 rows=30 loops=1)
        Group Key: days.bucket
        Batches: 1  Memory Usage: 48kB
        Buffers: shared hit=10410
        ->  Nested Loop Left Join  (cost=19.08..1231515.68 rows=342000 width=14) (actual time=409.591..421.473 rows=10260 loops=1)
              Buffers: shared hit=10410
              ->  Function Scan on generate_series days  (cost=0.01..10.01 rows=1000 width=8) (actual time=409.469..409.482 rows=30 loops=1)
              ->  Bitmap Heap Scan on fuel_slips  (cost=19.08..1228.09 rows=342 width=6) (actual time=0.097..0.346 rows=342 loops=30)
                    Recheck Cond: ((business_date = (days.bucket)::date) AND (voided_at IS NULL))
                    Heap Blocks: exact=10260
                    Buffers: shared hit=10410
                    ->  Bitmap Index Scan on fuel_slips_totals_idx  (cost=0.00..18.99 rows=342 width=0) (actual time=0.053..0.053 rows=342 loops=30)
                          Index Cond: (business_date = (days.bucket)::date)
                          Buffers: shared hit=150
Planning Time: 0.275 ms
JIT:
  Functions: 14
  Options: Inlining true, Optimization true, Expressions true, Deforming true
  Timing: Generation 40.064 ms, Inlining 94.078 ms, Optimization 142.887 ms, Emission 172.504 ms, Total 449.533 ms
Execution Time: 464.105 ms
```

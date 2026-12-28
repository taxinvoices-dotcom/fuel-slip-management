import type { Pool } from 'pg';

const MONEY = 'FM999999999990.00';

export type TotalsFilter = {
  driverId: string | null;
  vehicleId: string | null;
  fuelType: string | null;
};

export type TotalWindow = {
  from: string;
  to: string;
  label: string;
  amount: string;
  count: number;
  queriedAmount: string;
};

export type SummaryTotals = {
  zone: 'Africa/Johannesburg';
  weekStartsOn: number;
  today: TotalWindow;
  week: TotalWindow;
  month: TotalWindow;
};

export type PeriodGroup = {
  key: string;
  label: string;
  amount: string;
  count: number;
  queriedAmount: string;
};

export type PeriodTotals = {
  period: 'day' | 'week' | 'month';
  anchor: string;
  from: string;
  to: string;
  label: string;
  groupBy: 'none' | 'fuelType' | 'driver' | 'vehicle';
  rows: PeriodGroup[];
};

export type SeriesPoint = {
  start: string;
  amount: string;
  count: number;
  queriedAmount: string;
};

export type SeriesTotals = {
  granularity: 'day' | 'week' | 'month';
  from: string;
  to: string;
  points: SeriesPoint[];
};

type WindowRow = {
  from_date: string;
  to_date: string;
  amount: string;
  count: number;
  queried_amount: string;
};

type GroupRow = WindowRow & {
  key: string | null;
  label: string | null;
};

type PointRow = {
  start: string;
  amount: string;
  count: number;
  queried_amount: string;
};

/**
 * WHY: date_trunc('week') is Monday in PostgreSQL. WEEK_STARTS_ON 1 uses that date as it is.
 * A Sunday start shifts that Monday back one day, except when the day is itself Sunday:
 * date_trunc already puts Sunday in the previous Monday week, so a blind shift would land
 * a week early and drop Sunday from its own week. Any other start uses the same day-of-week
 * distance. The expression is built only from column names and parameter numbers.
 */
function weekStartSql(dateExpr: string, weekParam: string): string {
  return `CASE
    WHEN ${weekParam}::int = 1 THEN date_trunc('week', ${dateExpr})::date
    WHEN ${weekParam}::int = 0 AND EXTRACT(DOW FROM ${dateExpr})::int = 0 THEN (${dateExpr})::date
    WHEN ${weekParam}::int = 0 THEN (date_trunc('week', ${dateExpr})::date - 1)
    ELSE ((${dateExpr})::date - ((EXTRACT(DOW FROM ${dateExpr})::int - ${weekParam}::int + 7) % 7))
  END`;
}

function windowFromRow(row: WindowRow, label: (from: string, to: string) => string): TotalWindow {
  return {
    from: row.from_date,
    to: row.to_date,
    label: label(row.from_date, row.to_date),
    amount: row.amount,
    count: row.count,
    queriedAmount: row.queried_amount,
  };
}

/**
 * WHY: today, this week, and this month stay one statement, so a slip cannot arrive
 * between them and change only one window. Each window is its own index-only probe.
 * One scan of the widest window, filtered with LEAST and GREATEST, took about 80 ms
 * on the 500,000-slip set. The same month as a plain range finishes in a few milliseconds.
 * business_date is already the Johannesburg day, so this statement does not convert slip_at.
 * to_char keeps the sum as text. A numeric result would become a JavaScript float and lose a cent.
 * Voided slips stay out. A queried slip stays in the total and is also summed on its own.
 * The explain script runs this same text, so a plan check cannot pass on a different statement.
 */
export function summarySql(): string {
  const week = weekStartSql('clock.today', '$1');
  const match = `
        voided_at IS NULL
        AND ($2::uuid IS NULL OR driver_id = $2)
        AND ($3::uuid IS NULL OR vehicle_id = $3)
        AND ($4::text IS NULL OR fuel_type = $4::fuel_type)`;
  // WHY: the three windows share the voided and filter predicates. A second copy would let one window drop a slip the others still count.
  const probe = (where: string): string => `
    LEFT JOIN LATERAL (
      SELECT
        COALESCE(SUM(amount), 0) AS amount,
        COUNT(amount)::int AS counted,
        COALESCE(SUM(amount) FILTER (WHERE status = 'queried'), 0) AS queried
      FROM fuel_slips
      WHERE ${match}
        AND ${where}
      OFFSET 0
    )`;
  return `
    -- fuel_slips_totals_idx (business_date, fuel_type)
    -- INCLUDE (amount, driver_id, vehicle_id, status) WHERE voided_at IS NULL.
    -- One filtered scan of the month took about 80 ms. A day probe, a week probe, and a
    -- month probe are the same shape as the period totals. OFFSET 0 keeps each one as an
    -- index-only lookup. Counting amount, which is NOT NULL and included, stays off the heap.
    WITH clock AS (
      SELECT (now() AT TIME ZONE 'Africa/Johannesburg')::date AS today
    ),
    span AS (
      SELECT
        clock.today,
        ${week} AS week_from,
        (${week} + 7) AS week_to,
        date_trunc('month', clock.today)::date AS month_from,
        (date_trunc('month', clock.today)::date + interval '1 month')::date AS month_to
      FROM clock
    )
    SELECT
      span.today::text AS today_from,
      span.today::text AS today_to,
      to_char(today_slip.amount, '${MONEY}') AS today_amount,
      today_slip.counted AS today_count,
      to_char(today_slip.queried, '${MONEY}') AS today_queried,
      span.week_from::text AS week_from,
      (span.week_to - 1)::text AS week_to,
      to_char(week_slip.amount, '${MONEY}') AS week_amount,
      week_slip.counted AS week_count,
      to_char(week_slip.queried, '${MONEY}') AS week_queried,
      span.month_from::text AS month_from,
      (span.month_to - 1)::text AS month_to,
      to_char(month_slip.amount, '${MONEY}') AS month_amount,
      month_slip.counted AS month_count,
      to_char(month_slip.queried, '${MONEY}') AS month_queried
    FROM span
    ${probe('business_date = span.today')} AS today_slip ON true
    ${probe('business_date >= span.week_from AND business_date < span.week_to')} AS week_slip ON true
    ${probe('business_date >= span.month_from AND business_date < span.month_to')} AS month_slip ON true
  `;
}

export async function readSummary(
  db: Pool,
  filter: TotalsFilter,
  weekStartsOn: number,
  label: (from: string, to: string) => string,
): Promise<SummaryTotals> {
  const result = await db.query<
    WindowRow & {
      today_from: string;
      today_to: string;
      today_amount: string;
      today_count: number;
      today_queried: string;
      week_from: string;
      week_to: string;
      week_amount: string;
      week_count: number;
      week_queried: string;
      month_from: string;
      month_to: string;
      month_amount: string;
      month_count: number;
      month_queried: string;
    }
  >(summarySql(), [weekStartsOn, filter.driverId, filter.vehicleId, filter.fuelType]);
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error('Summary totals returned no row.');
  }
  return {
    zone: 'Africa/Johannesburg',
    weekStartsOn,
    today: windowFromRow(
      {
        from_date: row.today_from,
        to_date: row.today_to,
        amount: row.today_amount,
        count: row.today_count,
        queried_amount: row.today_queried,
      },
      label,
    ),
    week: windowFromRow(
      {
        from_date: row.week_from,
        to_date: row.week_to,
        amount: row.week_amount,
        count: row.week_count,
        queried_amount: row.week_queried,
      },
      label,
    ),
    month: windowFromRow(
      {
        from_date: row.month_from,
        to_date: row.month_to,
        amount: row.month_amount,
        count: row.month_count,
        queried_amount: row.month_queried,
      },
      label,
    ),
  };
}

const PERIOD_BOUNDS = (weekParam: string): string => `
  WITH anchor AS (
    SELECT $1::date AS day
  ),
  bounds AS (
    SELECT
      CASE $3::text
        WHEN 'day' THEN day
        WHEN 'week' THEN ${weekStartSql('day', weekParam)}
        ELSE date_trunc('month', day)::date
      END AS range_from,
      CASE $3::text
        WHEN 'day' THEN day + 1
        WHEN 'week' THEN ${weekStartSql('day', weekParam)} + 7
        ELSE (date_trunc('month', day)::date + interval '1 month')::date
      END AS range_to
    FROM anchor
  )
`;

const SLIP_MATCH = `
  slips.voided_at IS NULL
  AND slips.business_date >= bounds.range_from
  AND slips.business_date < bounds.range_to
  AND ($4::uuid IS NULL OR slips.driver_id = $4)
  AND ($5::uuid IS NULL OR slips.vehicle_id = $5)
  AND ($6::text IS NULL OR slips.fuel_type = $6::fuel_type)
`;

/**
 * WHY: the end date is exclusive. A slip at 22:00 UTC is 00:00 in Johannesburg the next day,
 * and a closed range would count that slip in both days. Half-open bounds make the seven
 * days of a week add up to the week, including the Sunday night that belongs to Monday.
 * The same partial totals index serves the date range. Fuel type is the index's second column.
 */
export function periodSql(groupBy: PeriodTotals['groupBy']): string {
  const bounds = PERIOD_BOUNDS('$2');
  if (groupBy === 'none') {
    return `
      ${bounds}
      -- fuel_slips_totals_idx serves business_date >= start AND business_date < end
      -- together with voided_at IS NULL. amount is included, so the sum need not be a float.
      SELECT
        'all' AS key,
        'All' AS label,
        bounds.range_from::text AS from_date,
        (bounds.range_to - 1)::text AS to_date,
        to_char(COALESCE(SUM(slips.amount), 0), '${MONEY}') AS amount,
        COUNT(slips.amount)::int AS count,
        to_char(COALESCE(SUM(slips.amount) FILTER (WHERE slips.status = 'queried'), 0), '${MONEY}') AS queried_amount
      FROM bounds
      LEFT JOIN fuel_slips AS slips ON ${SLIP_MATCH}
      GROUP BY bounds.range_from, bounds.range_to
    `;
  }
  if (groupBy === 'fuelType') {
    return `
      ${bounds}
      -- fuel_slips_totals_idx leads with business_date, fuel_type, so each fuel sum is the
      -- same index with an equality on the second column. Both fuels are listed even at zero,
      -- otherwise a quiet fuel would disappear and the groups would look short of the total.
      SELECT
        fuels.fuel AS key,
        fuels.fuel AS label,
        bounds.range_from::text AS from_date,
        (bounds.range_to - 1)::text AS to_date,
        to_char(COALESCE(SUM(slips.amount), 0), '${MONEY}') AS amount,
        COUNT(slips.amount)::int AS count,
        to_char(COALESCE(SUM(slips.amount) FILTER (WHERE slips.status = 'queried'), 0), '${MONEY}') AS queried_amount
      FROM bounds
      CROSS JOIN (VALUES ('diesel'), ('petrol')) AS fuels(fuel)
      LEFT JOIN fuel_slips AS slips
        ON slips.fuel_type = fuels.fuel::fuel_type
       AND ${SLIP_MATCH}
      GROUP BY fuels.fuel, bounds.range_from, bounds.range_to
      ORDER BY fuels.fuel
    `;
  }
  if (groupBy === 'driver') {
    return `
      ${bounds}
      -- With a driver id, fuel_slips_likely_duplicate_idx (driver_id, business_date, amount)
      -- seeks that driver, and voided_at is rechecked because the index keeps voided slips.
      -- Without a driver id, fuel_slips_totals_idx scans the date range and driver_id is included.
      -- The name comes from users after the sum, one row per driver who has a slip in the window.
      SELECT
        users.id::text AS key,
        users.name AS label,
        bounds.range_from::text AS from_date,
        (bounds.range_to - 1)::text AS to_date,
        to_char(COALESCE(SUM(slips.amount), 0), '${MONEY}') AS amount,
        COUNT(slips.amount)::int AS count,
        to_char(COALESCE(SUM(slips.amount) FILTER (WHERE slips.status = 'queried'), 0), '${MONEY}') AS queried_amount
      FROM bounds
      JOIN fuel_slips AS slips ON ${SLIP_MATCH}
      JOIN users ON users.id = slips.driver_id
      GROUP BY users.id, users.name, bounds.range_from, bounds.range_to
      ORDER BY SUM(slips.amount) DESC, users.name
    `;
  }
  return `
    ${bounds}
    -- fuel_slips_totals_idx supplies vehicle_id as an included column on the date range.
    -- A slip with no vehicle is still money, so those rows group as unassigned rather than vanish.
    SELECT
      COALESCE(vehicles.id::text, 'unassigned') AS key,
      COALESCE(vehicles.registration, 'unassigned') AS label,
      bounds.range_from::text AS from_date,
      (bounds.range_to - 1)::text AS to_date,
      to_char(COALESCE(SUM(slips.amount), 0), '${MONEY}') AS amount,
      COUNT(slips.amount)::int AS count,
      to_char(COALESCE(SUM(slips.amount) FILTER (WHERE slips.status = 'queried'), 0), '${MONEY}') AS queried_amount
    FROM bounds
    JOIN fuel_slips AS slips ON ${SLIP_MATCH}
    LEFT JOIN vehicles ON vehicles.id = slips.vehicle_id
    GROUP BY vehicles.id, vehicles.registration, bounds.range_from, bounds.range_to
    ORDER BY SUM(slips.amount) DESC, COALESCE(vehicles.registration, 'unassigned')
  `;
}

function groupsFrom(rows: GroupRow[]): PeriodGroup[] {
  return rows.flatMap((row) => {
    if (row.key === null || row.label === null) {
      return [];
    }
    return [
      {
        key: row.key,
        label: row.label,
        amount: row.amount,
        count: row.count,
        queriedAmount: row.queried_amount,
      },
    ];
  });
}

export async function readPeriod(
  db: Pool,
  input: TotalsFilter & {
    period: PeriodTotals['period'];
    anchor: string;
    groupBy: PeriodTotals['groupBy'];
    weekStartsOn: number;
  },
  label: (from: string, to: string) => string,
): Promise<PeriodTotals> {
  const result = await db.query<GroupRow>(periodSql(input.groupBy), [
    input.anchor,
    input.weekStartsOn,
    input.period,
    input.driverId,
    input.vehicleId,
    input.fuelType,
  ]);
  const first = result.rows[0];
  if (first === undefined) {
    const bounds = await db.query<{ from_date: string; to_date: string }>(
      `
      ${PERIOD_BOUNDS('$2')}
      SELECT bounds.range_from::text AS from_date, (bounds.range_to - 1)::text AS to_date
      FROM bounds
      `,
      [input.anchor, input.weekStartsOn, input.period],
    );
    const empty = bounds.rows[0];
    if (empty === undefined) {
      throw new Error('Period bounds returned no row.');
    }
    return {
      period: input.period,
      anchor: input.anchor,
      from: empty.from_date,
      to: empty.to_date,
      label: label(empty.from_date, empty.to_date),
      groupBy: input.groupBy,
      rows: [],
    };
  }
  return {
    period: input.period,
    anchor: input.anchor,
    from: first.from_date,
    to: first.to_date,
    label: label(first.from_date, first.to_date),
    groupBy: input.groupBy,
    rows: groupsFrom(result.rows),
  };
}

/**
 * WHY: the chart asks for every bucket in the range, including days with no slips.
 * Dropping the empty days would make a quiet Tuesday look like it never happened.
 * Each bucket is a lateral lookup on fuel_slips_totals_idx. OFFSET 0 stops the planner
 * from unnesting that lookup and hashing all 500,000 slips for a chart of a few hundred days.
 * fuel_slip_buckets prices the chart at 31 rows. generate_series of a parameter is priced
 * at about 1000, which turns on JIT, and compiling that plan takes longer than the probes.
 * The range is half-open at the exclusive end, and it is clipped to the requested dates
 * so a week bucket does not pull in a slip from outside the chart.
 */
export function seriesSql(granularity: SeriesTotals['granularity']): string {
  const sums = `
        to_char(COALESCE(SUM(slips.amount), 0), '${MONEY}') AS amount,
        COUNT(slips.amount)::int AS count,
        to_char(COALESCE(SUM(slips.amount) FILTER (WHERE slips.status = 'queried'), 0), '${MONEY}') AS queried_amount`;
  const filters = `
         AND ($3::uuid IS NULL OR fuel_slips.driver_id = $3)
         AND ($4::uuid IS NULL OR fuel_slips.vehicle_id = $4)
         AND ($5::text IS NULL OR fuel_slips.fuel_type = $5::fuel_type)`;
  if (granularity === 'day') {
    return `
      -- Each day probes fuel_slips_totals_idx with business_date = that day and voided_at IS NULL.
      SELECT
        days.bucket::text AS start,
        ${sums}
      FROM fuel_slip_buckets($1::date, $2::date, interval '1 day') AS days(bucket)
      LEFT JOIN LATERAL (
        SELECT amount, status
        FROM fuel_slips
        WHERE business_date = days.bucket::date
          AND voided_at IS NULL
          ${filters}
        OFFSET 0
      ) AS slips ON true
      GROUP BY days.bucket
      ORDER BY days.bucket
    `;
  }
  if (granularity === 'week') {
    const first = weekStartSql('$1::date', '$6');
    const last = weekStartSql('$2::date', '$6');
    return `
      -- Each week probes fuel_slips_totals_idx for business_date >= bucket AND business_date < bucket + 7,
      -- then the requested from/to clip the partial weeks at the ends.
      SELECT
        weeks.bucket::text AS start,
        ${sums}
      FROM fuel_slip_buckets((${first})::date, (${last})::date, interval '1 week') AS weeks(bucket)
      LEFT JOIN LATERAL (
        SELECT amount, status
        FROM fuel_slips
        WHERE business_date >= weeks.bucket::date
          AND business_date < weeks.bucket::date + 7
          AND business_date >= $1::date
          AND business_date < ($2::date + 1)
          AND voided_at IS NULL
          ${filters}
        OFFSET 0
      ) AS slips ON true
      GROUP BY weeks.bucket
      ORDER BY weeks.bucket
    `;
  }
  return `
    -- Each month probes fuel_slips_totals_idx for a half-open business_date range.
    -- date_trunc('month') is the bucket, clipped to the requested from and to.
    SELECT
      months.bucket::text AS start,
      ${sums}
    FROM fuel_slip_buckets(
      date_trunc('month', $1::date)::date,
      date_trunc('month', $2::date)::date,
      interval '1 month'
    ) AS months(bucket)
    LEFT JOIN LATERAL (
      SELECT amount, status
      FROM fuel_slips
      WHERE business_date >= months.bucket::date
        AND business_date < (months.bucket::date + interval '1 month')::date
        AND business_date >= $1::date
        AND business_date < ($2::date + 1)
        AND voided_at IS NULL
        ${filters}
      OFFSET 0
    ) AS slips ON true
    GROUP BY months.bucket
    ORDER BY months.bucket
  `;
}

export async function readSeries(
  db: Pool,
  input: TotalsFilter & {
    granularity: SeriesTotals['granularity'];
    from: string;
    to: string;
    weekStartsOn: number;
  },
): Promise<SeriesTotals> {
  const params =
    input.granularity === 'week'
      ? [input.from, input.to, input.driverId, input.vehicleId, input.fuelType, input.weekStartsOn]
      : [input.from, input.to, input.driverId, input.vehicleId, input.fuelType];
  const result = await db.query<PointRow>(seriesSql(input.granularity), params);
  return {
    granularity: input.granularity,
    from: input.from,
    to: input.to,
    points: result.rows.map((row) => ({
      start: row.start,
      amount: row.amount,
      count: row.count,
      queriedAmount: row.queried_amount,
    })),
  };
}

import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { DailyTotalsChart } from '../../components/DailyTotalsChart/DailyTotalsChart.tsx';
import { ErrorState } from '../../components/ErrorState/ErrorState.tsx';
import { OfflineBanner } from '../../components/OfflineBanner/OfflineBanner.tsx';
import { PageFrame } from '../../components/PageFrame/PageFrame.tsx';
import { Skeleton } from '../../components/Skeleton/Skeleton.tsx';
import { StatusChip, type SlipChipStatus } from '../../components/StatusChip/StatusChip.tsx';
import { ApiError, apiRequest } from '../../lib/api.ts';
import { formatRand } from '../../lib/formatRand.ts';
import { johannesburgToday, shiftIsoDate } from '../../lib/johannesburgDay.ts';
import { formatBusinessDate, fuelLabel } from '../../lib/slipDisplay.ts';
import './FinancePage.css';

const POLL_MS = 15_000;

type TotalWindow = {
  from: string;
  to: string;
  label: string;
  amount: string;
  count: number;
  queriedAmount: string;
};

type Summary = {
  today: TotalWindow;
  week: TotalWindow;
  month: TotalWindow;
};

type CreditSummary = {
  baselineType: string;
  baselineDate: string | null;
  baselineAmount: string;
  topUpsSinceBaseline: string;
  topUpCount: number;
  slipsSinceBaseline: string;
  slipCount: number;
  remaining: string;
  overdrawn: boolean;
};

type FilterOptions = {
  drivers: { id: string; name: string }[];
  vehicles: { id: string; registration: string }[];
};

type Series = {
  points: { start: string; amount: string }[];
};

type LatestSlip = {
  id: string;
  amount: string;
  fuelType: string;
  status: string;
  businessDate: string;
  driverName: string;
  vehicleRegistration: string | null;
};

type Filters = {
  driverId: string;
  vehicleId: string;
  fuelType: string;
};

/**
 * WHY: each card has its own query. A failed credit read must not hide today's total,
 * and a filter change must refetch the three windows together.
 */
export function FinancePage({ pollMs = POLL_MS }: { pollMs?: number }) {
  const [filters, setFilters] = useState<Filters>({ driverId: '', vehicleId: '', fuelType: '' });
  const query = filterQuery(filters);
  const options = useQuery({
    queryKey: ['finance-filters'],
    queryFn: () => readJson<FilterOptions>('/api/finance/filters'),
  });
  const summary = useQuery({
    queryKey: ['finance-summary', query],
    queryFn: () => readJson<Summary>(`/api/finance/totals/summary${query}`),
  });
  const credit = useQuery({
    queryKey: ['finance-credit'],
    queryFn: () => readJson<CreditSummary>('/api/finance/credit/summary'),
  });
  const today = johannesburgToday();
  const series = useQuery({
    queryKey: ['finance-series', query, today],
    queryFn: () =>
      readJson<Series>(
        `/api/finance/totals/series?granularity=day&from=${shiftIsoDate(today, -29)}&to=${today}${query.replace('?', '&')}`,
      ),
  });
  const latest = useQuery({
    queryKey: ['finance-latest', query],
    queryFn: () => readJson<{ slips: LatestSlip[] }>(`/api/finance/slips${query}`),
  });
  const review = useReviewPoll(pollMs);

  return (
    <PageFrame title="Finance" className="finance-page">
      <OfflineBanner />
      <form className="finance-page__filters" onSubmit={(event) => event.preventDefault()}>
        <FilterSelect
          id="finance-driver"
          label="Driver"
          value={filters.driverId}
          emptyLabel="All drivers"
          options={(options.data?.drivers ?? []).map((driver) => ({
            value: driver.id,
            label: driver.name,
          }))}
          onChange={(driverId) => setFilters((current) => ({ ...current, driverId }))}
        />
        <FilterSelect
          id="finance-vehicle"
          label="Vehicle"
          value={filters.vehicleId}
          emptyLabel="All vehicles"
          options={(options.data?.vehicles ?? []).map((vehicle) => ({
            value: vehicle.id,
            label: vehicle.registration,
          }))}
          onChange={(vehicleId) => setFilters((current) => ({ ...current, vehicleId }))}
        />
        <FilterSelect
          id="finance-fuel"
          label="Fuel type"
          value={filters.fuelType}
          emptyLabel="All fuel types"
          options={[
            { value: 'petrol', label: 'Petrol' },
            { value: 'diesel', label: 'Diesel' },
          ]}
          onChange={(fuelType) => setFilters((current) => ({ ...current, fuelType }))}
        />
      </form>
      {options.isError ? (
        <ErrorState
          title="Could not load filters"
          message={errorMessage(options.error)}
          onRetry={() => {
            void options.refetch();
          }}
        />
      ) : null}

      <ReviewBadge review={review} />

      <section className="finance-page__cards" aria-label="Spend totals">
        <SummaryCard title="Today" window={summary.data?.today} query={summary} />
        <SummaryCard title="This week" window={summary.data?.week} query={summary} />
        <SummaryCard title="This month" window={summary.data?.month} query={summary} />
      </section>

      <CreditCard credit={credit} />

      <section className="finance-page__panel">
        <h2>Last 30 days</h2>
        {series.isPending ? <Skeleton label="Loading daily totals" /> : null}
        {series.isError ? (
          <ErrorState
            title="Could not load the chart"
            message={errorMessage(series.error)}
            onRetry={() => {
              void series.refetch();
            }}
          />
        ) : null}
        {series.data ? <DailyTotalsChart points={series.data.points} /> : null}
      </section>

      <section className="finance-page__panel">
        <h2>Latest slips</h2>
        {latest.isPending ? <Skeleton label="Loading latest slips" /> : null}
        {latest.isError ? (
          <ErrorState
            title="Could not load latest slips"
            message={errorMessage(latest.error)}
            onRetry={() => {
              void latest.refetch();
            }}
          />
        ) : null}
        {latest.data && latest.data.slips.length === 0 ? <p>No slips yet.</p> : null}
        {latest.data && latest.data.slips.length > 0 ? (
          <ul className="finance-page__slips">
            {latest.data.slips.slice(0, 10).map((slip) => (
              <li key={slip.id} className="finance-page__slip">
                <p>{formatBusinessDate(slip.businessDate)}</p>
                <p className="finance-page__amount">{formatRand(slip.amount)}</p>
                <p>
                  {slip.driverName} · {fuelLabel(slip.fuelType)} ·{' '}
                  {slip.vehicleRegistration ?? 'No vehicle'}
                </p>
                {isChipStatus(slip.status) ? <StatusChip status={slip.status} /> : null}
              </li>
            ))}
          </ul>
        ) : null}
      </section>
    </PageFrame>
  );
}

function SummaryCard({
  title,
  window,
  query,
}: {
  title: string;
  window: TotalWindow | undefined;
  query: { isPending: boolean; isError: boolean; error: unknown; refetch: () => unknown };
}) {
  return (
    <article className="finance-page__card">
      <h2>{title}</h2>
      {query.isPending ? <Skeleton label={`Loading ${title}`} /> : null}
      {query.isError ? (
        <ErrorState
          title={`Could not load ${title}`}
          message={errorMessage(query.error)}
          onRetry={() => {
            void query.refetch();
          }}
        />
      ) : null}
      {window ? (
        <>
          <p className="finance-page__figure">{formatRand(window.amount)}</p>
          <p>
            {window.count} {window.count === 1 ? 'slip' : 'slips'}
          </p>
          <p className="finance-page__range">{window.label}</p>
          <p className="finance-page__queried">Queried {formatRand(window.queriedAmount)}</p>
        </>
      ) : null}
    </article>
  );
}

function CreditCard({
  credit,
}: {
  credit: {
    isPending: boolean;
    isError: boolean;
    error: unknown;
    data?: CreditSummary;
    refetch: () => unknown;
  };
}) {
  const remaining = credit.data;
  return (
    <section className="finance-page__panel">
      <h2>Remaining credit</h2>
      {credit.isPending ? <Skeleton label="Loading credit" /> : null}
      {credit.isError ? (
        <ErrorState
          title="Could not load credit"
          message={errorMessage(credit.error)}
          onRetry={() => {
            void credit.refetch();
          }}
        />
      ) : null}
      {remaining ? (
        <>
          <p
            className={
              remaining.overdrawn
                ? 'finance-page__figure finance-page__figure--overdrawn'
                : 'finance-page__figure'
            }
          >
            {formatRand(remaining.remaining)}
          </p>
          {remaining.overdrawn ? <p className="finance-page__overdrawn">Overdrawn</p> : null}
          <details>
            <summary>How this is worked out</summary>
            <p>
              Baseline {remaining.baselineDate ?? 'none'} {formatRand(remaining.baselineAmount)}
            </p>
            <p>
              Top-ups {remaining.topUpCount} {formatRand(remaining.topUpsSinceBaseline)}
            </p>
            <p>
              Slips counted {remaining.slipCount} {formatRand(remaining.slipsSinceBaseline)}
            </p>
          </details>
        </>
      ) : null}
    </section>
  );
}

function ReviewBadge({
  review,
}: {
  review: { count: number | null; error?: string; retry: () => void };
}) {
  if (review.error) {
    return (
      <ErrorState
        title="Could not load the review count"
        message={review.error}
        onRetry={review.retry}
      />
    );
  }
  if (review.count === null) {
    return <Skeleton label="Loading review count" />;
  }
  if (review.count === 0) {
    return <p>No slips are waiting for review.</p>;
  }
  const label =
    review.count === 1 ? '1 slip awaiting review' : `${review.count} slips awaiting review`;
  return (
    <Link className="finance-page__badge" to="/finance/slips?status=submitted">
      {label}
    </Link>
  );
}

function FilterSelect({
  id,
  label,
  value,
  emptyLabel,
  options,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  emptyLabel: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
}) {
  return (
    <label className="finance-page__filter" htmlFor={id}>
      {label}
      <select id={id} value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">{emptyLabel}</option>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}

/**
 * WHY: the badge polls only while the tab is visible. A hidden tab would otherwise keep
 * asking for a count nobody can see. Coming back to the tab refreshes at once.
 */
function useReviewPoll(pollMs: number): {
  count: number | null;
  error?: string;
  retry: () => void;
} {
  const [count, setCount] = useState<number | null>(null);
  const [error, setError] = useState<string | undefined>();
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    const load = (): void => {
      void apiRequest('/api/finance/alerts/summary')
        .then((response) => response.json() as Promise<{ awaitingReview?: unknown }>)
        .then((body) => {
          if (stopped) {
            return;
          }
          if (typeof body.awaitingReview !== 'number') {
            setError('The review count could not be loaded.');
            return;
          }
          setCount(body.awaitingReview);
          setError(undefined);
        })
        .catch((caught: unknown) => {
          if (!stopped) {
            setError(errorMessage(caught));
          }
        });
    };
    const stop = (): void => {
      window.clearInterval(timer);
      timer = undefined;
    };
    const start = (): void => {
      stop();
      if (document.visibilityState !== 'visible') {
        return;
      }
      load();
      timer = window.setInterval(load, pollMs);
    };
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') {
        start();
      } else {
        stop();
      }
    };
    start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stopped = true;
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [pollMs, tick]);

  return {
    count,
    error,
    retry: () => {
      setTick((value) => value + 1);
    },
  };
}

function filterQuery(filters: Filters): string {
  const params = new URLSearchParams();
  if (filters.driverId) {
    params.set('driverId', filters.driverId);
  }
  if (filters.vehicleId) {
    params.set('vehicleId', filters.vehicleId);
  }
  if (filters.fuelType) {
    params.set('fuelType', filters.fuelType);
  }
  const text = params.toString();
  return text === '' ? '' : `?${text}`;
}

async function readJson<T>(path: string): Promise<T> {
  const response = await apiRequest(path);
  return (await response.json()) as T;
}

function errorMessage(error: unknown): string {
  return error instanceof ApiError ? error.message : 'Try again.';
}

function isChipStatus(status: string): status is SlipChipStatus {
  return (
    status === 'submitted' || status === 'verified' || status === 'queried' || status === 'voided'
  );
}

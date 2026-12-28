import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { Button } from '../../components/Button/Button.tsx';
import { DataList } from '../../components/DataList/DataList.tsx';
import { ErrorState } from '../../components/ErrorState/ErrorState.tsx';
import { OfflineBanner } from '../../components/OfflineBanner/OfflineBanner.tsx';
import { PageFrame } from '../../components/PageFrame/PageFrame.tsx';
import { Skeleton } from '../../components/Skeleton/Skeleton.tsx';
import { StatusChip, type SlipChipStatus } from '../../components/StatusChip/StatusChip.tsx';
import { TextField } from '../../components/TextField/TextField.tsx';
import { ApiError, apiRequest } from '../../lib/api.ts';
import { formatRand } from '../../lib/formatRand.ts';
import {
  johannesburgMonth,
  johannesburgToday,
  johannesburgWeek,
} from '../../lib/johannesburgDay.ts';
import { formatBusinessDate, fuelLabel } from '../../lib/slipDisplay.ts';
import { FinanceSlipDetail } from './FinanceSlipDetail.tsx';
import { readSlipSearch, slipApiQuery, writeSlipSearch, type SlipSearch } from './slipSearch.ts';
import './FinanceSlipsPage.css';
import './FinanceSlipDetail.css';

type FinanceSlip = {
  id: string;
  amount: string;
  fuelType: string;
  status: string;
  businessDate: string;
  driverName: string;
  vehicleRegistration: string | null;
  voidedAt: string | null;
};

type SlipPage = {
  slips: FinanceSlip[];
  nextCursor: string | null;
  filteredTotal?: { amount: string; count: number };
};

type FilterOptions = {
  drivers: { id: string; name: string }[];
  vehicles: { id: string; registration: string }[];
};

/**
 * WHY: the filters stay in the address bar. A refresh, a bookmark, and a shared link then
 * open the same search. The cursor stays in memory so that shared link starts at the first page.
 */
export function FinanceSlipsPage() {
  const { id } = useParams();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const search = useMemo(() => readSlipSearch(params), [params]);
  const wide = useWideScreen();
  const [draft, setDraft] = useState<SlipSearch>(search);
  const [extra, setExtra] = useState<FinanceSlip[]>([]);
  const [loadedCursor, setLoadedCursor] = useState<string | null | undefined>(undefined);
  const [loadingMore, setLoadingMore] = useState(false);
  const [exporting, setExporting] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | undefined>();

  useEffect(() => {
    setDraft(search);
    setExtra([]);
    setLoadedCursor(undefined);
  }, [search]);

  const options = useQuery({
    queryKey: ['finance-filters'],
    queryFn: async () => {
      const response = await apiRequest('/api/finance/filters');
      return (await response.json()) as FilterOptions;
    },
  });
  const list = useQuery({
    queryKey: ['finance-slips', slipApiQuery(search, { includeFilteredTotal: true })],
    queryFn: async () => {
      const response = await apiRequest(
        `/api/finance/slips${slipApiQuery(search, { includeFilteredTotal: true })}`,
      );
      return (await response.json()) as SlipPage;
    },
  });

  const slips = [...(list.data?.slips ?? []), ...extra];
  const nextCursor = loadedCursor === undefined ? (list.data?.nextCursor ?? null) : loadedCursor;

  function apply(next: SlipSearch) {
    setParams(writeSlipSearch(next));
  }

  async function loadMore() {
    if (!nextCursor || loadingMore) {
      return;
    }
    setLoadingMore(true);
    try {
      const response = await apiRequest(
        `/api/finance/slips${slipApiQuery(search, { cursor: nextCursor })}`,
      );
      const page = (await response.json()) as SlipPage;
      setExtra((current) => [...current, ...page.slips]);
      setLoadedCursor(page.nextCursor);
    } finally {
      setLoadingMore(false);
    }
  }

  async function download(format: 'csv' | 'xlsx' | 'pdf') {
    setExporting(format);
    setExportError(undefined);
    try {
      const query = slipApiQuery(search);
      const join = query === '' ? '?' : `${query}&`;
      const response = await fetch(`/api/finance/export${join}format=${format}`, {
        credentials: 'include',
      });
      if (!response.ok) {
        const body = (await response.json()) as { error?: { message?: string } };
        throw new Error(body.error?.message ?? 'The export could not be downloaded.');
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `fuel-slips.${format === 'xlsx' ? 'xlsx' : format}`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (caught) {
      setExportError(
        caught instanceof Error ? caught.message : 'The export could not be downloaded.',
      );
    } finally {
      setExporting(null);
    }
  }

  if (id && !wide) {
    return (
      <PageFrame title="Slip" className="finance-slips-page">
        <OfflineBanner />
        <Link to={`/finance/slips${slipApiQuery(search)}`}>Back to slips</Link>
        <FinanceSlipDetail
          slipId={id}
          vehicles={options.data?.vehicles ?? []}
          onChanged={() => {
            void list.refetch();
          }}
        />
      </PageFrame>
    );
  }

  return (
    <PageFrame title="Finance slips" className="finance-slips-page">
      <OfflineBanner />
      {search.status === 'submitted' ? <p>Showing slips waiting for review.</p> : null}
      <form
        className="finance-slips-page__filters"
        onSubmit={(event) => {
          event.preventDefault();
          apply(draft);
        }}
      >
        <div className="finance-slips-page__quick">
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              const today = johannesburgToday();
              apply({ ...draft, from: today, to: today });
            }}
          >
            Show today
          </Button>
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              const week = johannesburgWeek(johannesburgToday());
              apply({ ...draft, from: week.from, to: week.to });
            }}
          >
            Show this week
          </Button>
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              const month = johannesburgMonth(johannesburgToday());
              apply({ ...draft, from: month.from, to: month.to });
            }}
          >
            Show this month
          </Button>
        </div>
        <TextField
          id="slip-from"
          label="From"
          type="date"
          value={draft.from}
          onChange={(event) => setDraft({ ...draft, from: event.target.value })}
        />
        <TextField
          id="slip-to"
          label="To"
          type="date"
          value={draft.to}
          onChange={(event) => setDraft({ ...draft, to: event.target.value })}
        />
        <FilterSelect
          id="slip-driver"
          label="Driver"
          value={draft.driverId}
          emptyLabel="All drivers"
          options={(options.data?.drivers ?? []).map((driver) => ({
            value: driver.id,
            label: driver.name,
          }))}
          onChange={(driverId) => setDraft({ ...draft, driverId })}
        />
        <FilterSelect
          id="slip-vehicle"
          label="Vehicle"
          value={draft.vehicleId}
          emptyLabel="All vehicles"
          options={(options.data?.vehicles ?? []).map((vehicle) => ({
            value: vehicle.id,
            label: vehicle.registration,
          }))}
          onChange={(vehicleId) => setDraft({ ...draft, vehicleId })}
        />
        <FilterSelect
          id="slip-fuel"
          label="Fuel type"
          value={draft.fuelType}
          emptyLabel="All fuel types"
          options={[
            { value: 'petrol', label: 'Petrol' },
            { value: 'diesel', label: 'Diesel' },
          ]}
          onChange={(fuelType) => setDraft({ ...draft, fuelType })}
        />
        <FilterSelect
          id="slip-status"
          label="Status"
          value={draft.status}
          emptyLabel="All statuses"
          options={[
            { value: 'submitted', label: 'Submitted' },
            { value: 'verified', label: 'Verified' },
            { value: 'queried', label: 'Queried' },
          ]}
          onChange={(status) => setDraft({ ...draft, status })}
        />
        <TextField
          id="slip-amount-exact"
          label="Exact amount"
          value={draft.amountExact}
          onChange={(event) => setDraft({ ...draft, amountExact: event.target.value })}
        />
        <TextField
          id="slip-amount-min"
          label="Amount from"
          value={draft.amountMin}
          onChange={(event) => setDraft({ ...draft, amountMin: event.target.value })}
        />
        <TextField
          id="slip-amount-max"
          label="Amount to"
          value={draft.amountMax}
          onChange={(event) => setDraft({ ...draft, amountMax: event.target.value })}
        />
        <TextField
          id="slip-number"
          label="Slip number"
          value={draft.slipNumber}
          onChange={(event) => setDraft({ ...draft, slipNumber: event.target.value })}
        />
        <Button type="submit" variant="primary">
          Search
        </Button>
      </form>

      <div className="finance-slips-page__exports">
        <Button
          type="button"
          variant="secondary"
          disabled={exporting !== null}
          loading={exporting === 'csv'}
          onClick={() => {
            void download('csv');
          }}
        >
          CSV
        </Button>
        <Button
          type="button"
          variant="secondary"
          disabled={exporting !== null}
          loading={exporting === 'xlsx'}
          onClick={() => {
            void download('xlsx');
          }}
        >
          Excel
        </Button>
        <Button
          type="button"
          variant="secondary"
          disabled={exporting !== null}
          loading={exporting === 'pdf'}
          onClick={() => {
            void download('pdf');
          }}
        >
          PDF
        </Button>
      </div>
      {exporting ? (
        <p>Preparing the {exporting === 'xlsx' ? 'Excel' : exporting.toUpperCase()} export…</p>
      ) : null}
      {exportError ? <p role="alert">{exportError}</p> : null}

      {list.isPending ? <Skeleton label="Loading slips" /> : null}
      {list.isError ? (
        <ErrorState
          title="Could not load slips"
          message={list.error instanceof ApiError ? list.error.message : 'Try again.'}
          onRetry={() => {
            void list.refetch();
          }}
        />
      ) : null}
      {list.data?.filteredTotal ? (
        <p>
          Total for these results: {formatRand(list.data.filteredTotal.amount)} ·{' '}
          {list.data.filteredTotal.count} slips
        </p>
      ) : null}
      {list.data && slips.length === 0 ? <p>No slips match this search.</p> : null}
      {slips.length > 0 ? (
        <DataList
          caption="Matching slips"
          columns={[
            { key: 'date', header: 'Date' },
            { key: 'driver', header: 'Driver' },
            { key: 'amount', header: 'Amount' },
            { key: 'fuel', header: 'Fuel' },
            { key: 'status', header: 'Status' },
          ]}
          rows={slips.map((slip) => ({
            id: slip.id,
            cells: {
              date: (
                <Link to={`/finance/slips/${slip.id}${slipApiQuery(search)}`}>
                  {formatBusinessDate(slip.businessDate)}
                </Link>
              ),
              driver: slip.driverName,
              amount: formatRand(slip.amount),
              fuel: fuelLabel(slip.fuelType),
              status: isChipStatus(slip.voidedAt ? 'voided' : slip.status) ? (
                <StatusChip status={slip.voidedAt ? 'voided' : (slip.status as SlipChipStatus)} />
              ) : (
                slip.status
              ),
            },
          }))}
        />
      ) : null}
      {nextCursor ? (
        <Button
          type="button"
          variant="secondary"
          disabled={loadingMore}
          loading={loadingMore}
          onClick={() => {
            void loadMore();
          }}
        >
          Load more
        </Button>
      ) : null}

      {id && wide ? (
        <aside className="finance-slips-page__panel">
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              void navigate(`/finance/slips${slipApiQuery(search)}`);
            }}
          >
            Close slip
          </Button>
          <FinanceSlipDetail
            slipId={id}
            vehicles={options.data?.vehicles ?? []}
            onChanged={() => {
              void list.refetch();
            }}
          />
        </aside>
      ) : null}
    </PageFrame>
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
    <label className="finance-slips-page__filter" htmlFor={id}>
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

function useWideScreen(): boolean {
  const [wide, setWide] = useState(() =>
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(min-width: 768px)').matches
      : false,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') {
      return;
    }
    const media = window.matchMedia('(min-width: 768px)');
    const onChange = () => setWide(media.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);
  return wide;
}

function isChipStatus(status: string): status is SlipChipStatus {
  return (
    status === 'submitted' || status === 'verified' || status === 'queried' || status === 'voided'
  );
}

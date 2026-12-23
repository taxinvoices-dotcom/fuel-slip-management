import { useInfiniteQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { Button } from '../../components/Button/Button.tsx';
import { EmptyState } from '../../components/EmptyState/EmptyState.tsx';
import { ErrorState } from '../../components/ErrorState/ErrorState.tsx';
import { OfflineBanner } from '../../components/OfflineBanner/OfflineBanner.tsx';
import { PageFrame } from '../../components/PageFrame/PageFrame.tsx';
import { Skeleton } from '../../components/Skeleton/Skeleton.tsx';
import { StatusChip, type SlipChipStatus } from '../../components/StatusChip/StatusChip.tsx';
import { apiRequest } from '../../lib/api.ts';
import { listQueue, subscribeQueue, type QueueItem } from '../../lib/sendQueue.ts';
import { formatBusinessDate, formatSlipAmount, fuelLabel } from '../../lib/slipDisplay.ts';
import './MySlipsPage.css';

export type OwnSlip = {
  id: string;
  amount: string;
  fuelType: string;
  status: string;
  uploadedAt: string;
  businessDate: string;
  vehicleRegistration: string | null;
};

type SlipPage = {
  slips: OwnSlip[];
  nextCursor: string | null;
};

/**
 * WHY: Load more is a button, not a scroll listener. A buggy observer can page forever
 * and hammer the API. The cursor comes from the previous response, so the phone asks
 * for the next twenty only when the driver taps.
 */
export function MySlipsPage() {
  const [queued, setQueued] = useState<QueueItem[]>([]);
  const slipsQuery = useInfiniteQuery({
    queryKey: ['my-slips'],
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) => {
      const query = pageParam === null ? '' : `?cursor=${encodeURIComponent(pageParam)}`;
      const response = await apiRequest(`/api/slips/mine${query}`);
      return (await response.json()) as SlipPage;
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });

  useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      void listQueue().then((items) => {
        if (!cancelled) {
          setQueued(items);
        }
      });
    };
    refresh();
    const unsubscribe = subscribeQueue(() => {
      refresh();
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  const slips = slipsQuery.data?.pages.flatMap((page) => page.slips) ?? [];
  const loading = slipsQuery.isPending;
  const error = slipsQuery.isError;

  return (
    <PageFrame title="My slips" className="my-slips-page">
      <OfflineBanner />
      {queued.length > 0 ? (
        <section className="my-slips-page__queued" aria-label="Waiting to send">
          <h2>Waiting to send</h2>
          <ul className="my-slips-page__list">
            {queued.map((item) => (
              <li key={item.id} className="my-slips-page__card">
                <p className="my-slips-page__amount">{formatSlipAmount(item.fields.amount)}</p>
                <p>{fuelLabel(item.fields.fuelType)}</p>
                <p>Waiting to send</p>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {loading ? <Skeleton label="Loading slips" /> : null}
      {error ? (
        <ErrorState
          title="Could not load slips"
          message="Check the signal and try again."
          onRetry={() => {
            void slipsQuery.refetch();
          }}
        />
      ) : null}
      {!loading && !error && slips.length === 0 && queued.length === 0 ? (
        <EmptyState title="No slips yet">Submit a slip and it will show here.</EmptyState>
      ) : null}
      {!loading && !error && slips.length === 0 && queued.length === 0 ? (
        <Link className="my-slips-page__submit" to="/submit">
          Submit a slip
        </Link>
      ) : null}
      {slips.length > 0 ? (
        <ul className="my-slips-page__list">
          {slips.map((slip) => (
            <li key={slip.id}>
              <Link className="my-slips-page__card" to={`/my-slips/${slip.id}`}>
                <p className="my-slips-page__date">{formatBusinessDate(slip.businessDate)}</p>
                <p className="my-slips-page__amount">{formatSlipAmount(slip.amount)}</p>
                <p>{fuelLabel(slip.fuelType)}</p>
                <p>{slip.vehicleRegistration ?? 'No vehicle'}</p>
                {isChipStatus(slip.status) ? <StatusChip status={slip.status} /> : null}
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
      {slipsQuery.hasNextPage ? (
        <Button
          type="button"
          variant="secondary"
          loading={slipsQuery.isFetchingNextPage}
          onClick={() => {
            void slipsQuery.fetchNextPage();
          }}
        >
          Load more
        </Button>
      ) : null}
    </PageFrame>
  );
}

function isChipStatus(status: string): status is SlipChipStatus {
  return (
    status === 'submitted' || status === 'verified' || status === 'queried' || status === 'voided'
  );
}

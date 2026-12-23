import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router';
import { ErrorState } from '../../components/ErrorState/ErrorState.tsx';
import { OfflineBanner } from '../../components/OfflineBanner/OfflineBanner.tsx';
import { PageFrame } from '../../components/PageFrame/PageFrame.tsx';
import { Skeleton } from '../../components/Skeleton/Skeleton.tsx';
import { StatusChip, type SlipChipStatus } from '../../components/StatusChip/StatusChip.tsx';
import { ApiError, apiRequest } from '../../lib/api.ts';
import { formatRand } from '../../lib/formatRand.ts';
import { formatBusinessDate, fuelLabel } from '../../lib/slipDisplay.ts';
import './FinanceSlipsPage.css';

type FinanceSlip = {
  id: string;
  amount: string;
  fuelType: string;
  status: string;
  businessDate: string;
  driverName: string;
  vehicleRegistration: string | null;
};

/**
 * WHY: the review badge opens this list with status=submitted. The query string is the
 * filter, so a refresh keeps the same slips.
 */
export function FinanceSlipsPage() {
  const [params] = useSearchParams();
  const status = params.get('status') ?? '';
  const slips = useQuery({
    queryKey: ['finance-slips', status],
    queryFn: async () => {
      const query = status === '' ? '' : `?status=${encodeURIComponent(status)}`;
      const response = await apiRequest(`/api/finance/slips${query}`);
      return (await response.json()) as { slips: FinanceSlip[] };
    },
  });

  return (
    <PageFrame title="Finance slips" className="finance-slips-page">
      <OfflineBanner />
      {status === 'submitted' ? <p>Showing slips waiting for review.</p> : null}
      {slips.isPending ? <Skeleton label="Loading slips" /> : null}
      {slips.isError ? (
        <ErrorState
          title="Could not load slips"
          message={slips.error instanceof ApiError ? slips.error.message : 'Try again.'}
          onRetry={() => {
            void slips.refetch();
          }}
        />
      ) : null}
      {slips.data && slips.data.slips.length === 0 ? <p>No slips to review.</p> : null}
      {slips.data && slips.data.slips.length > 0 ? (
        <ul className="finance-slips-page__list">
          {slips.data.slips.map((slip) => (
            <li key={slip.id} className="finance-slips-page__card">
              <p>{formatBusinessDate(slip.businessDate)}</p>
              <p className="finance-slips-page__amount">{formatRand(slip.amount)}</p>
              <p>
                {slip.driverName} · {fuelLabel(slip.fuelType)} ·{' '}
                {slip.vehicleRegistration ?? 'No vehicle'}
              </p>
              {isChipStatus(slip.status) ? <StatusChip status={slip.status} /> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </PageFrame>
  );
}

function isChipStatus(status: string): status is SlipChipStatus {
  return (
    status === 'submitted' || status === 'verified' || status === 'queried' || status === 'voided'
  );
}

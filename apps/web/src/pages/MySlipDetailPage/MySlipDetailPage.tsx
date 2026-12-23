import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { Alert } from '../../components/Alert/Alert.tsx';
import { ErrorState } from '../../components/ErrorState/ErrorState.tsx';
import { OfflineBanner } from '../../components/OfflineBanner/OfflineBanner.tsx';
import { PageFrame } from '../../components/PageFrame/PageFrame.tsx';
import { Skeleton } from '../../components/Skeleton/Skeleton.tsx';
import { StatusChip, type SlipChipStatus } from '../../components/StatusChip/StatusChip.tsx';
import { ApiError, apiRequest } from '../../lib/api.ts';
import { formatBusinessDate, formatSlipAmount, fuelLabel } from '../../lib/slipDisplay.ts';
import type { OwnSlip } from '../MySlipsPage/MySlipsPage.tsx';
import './MySlipDetailPage.css';

type SlipDetail = OwnSlip & {
  notes: string | null;
};

/**
 * WHY: the photo URL is requested only when this screen opens, and it expires in 60
 * seconds. The URL stays in this component, not in a module variable that would survive
 * logout. A failed image asks for a new link once, because an expired signature looks
 * the same as a broken photo to the img tag.
 */
export function MySlipDetailPage() {
  const { id = '' } = useParams();
  const detail = useQuery({
    queryKey: ['my-slip', id],
    enabled: id.length > 0,
    queryFn: async () => {
      const response = await apiRequest(`/api/slips/${id}`);
      return (await response.json()) as SlipDetail;
    },
  });

  return (
    <PageFrame title="Slip" className="my-slip-detail">
      <OfflineBanner />
      <Link to="/my-slips">Back to my slips</Link>
      {detail.isPending ? <Skeleton label="Loading slip" /> : null}
      {detail.isError ? (
        <ErrorState
          title="Could not load this slip"
          message={detail.error instanceof ApiError ? detail.error.message : 'Try again.'}
          onRetry={() => {
            void detail.refetch();
          }}
        />
      ) : null}
      {detail.data ? <SlipBody slip={detail.data} /> : null}
    </PageFrame>
  );
}

function SlipBody({ slip }: { slip: SlipDetail }) {
  return (
    <>
      {slip.status === 'queried' ? (
        <Alert tone="error">
          {slip.notes?.trim() ? slip.notes : 'Finance asked about this slip.'}
        </Alert>
      ) : null}
      <p>{formatBusinessDate(slip.businessDate)}</p>
      <p className="my-slip-detail__amount">{formatSlipAmount(slip.amount)}</p>
      <p>{fuelLabel(slip.fuelType)}</p>
      <p>{slip.vehicleRegistration ?? 'No vehicle'}</p>
      {isChipStatus(slip.status) ? <StatusChip status={slip.status} /> : null}
      <SlipPhoto slipId={slip.id} />
    </>
  );
}

function SlipPhoto({ slipId }: { slipId: string }) {
  const [url, setUrl] = useState<string | undefined>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | undefined>();
  const refreshes = useRef(0);
  const timer = useRef<number | undefined>(undefined);

  const loadPhoto = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const response = await apiRequest(`/api/slips/${slipId}/photo-url`);
      const body = (await response.json()) as { url?: unknown; expiresInSeconds?: unknown };
      if (typeof body.url !== 'string' || body.url.length === 0) {
        throw new Error('missing url');
      }
      setUrl(body.url);
      const seconds = typeof body.expiresInSeconds === 'number' ? body.expiresInSeconds : 60;
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(
        () => {
          void loadPhoto();
        },
        Math.max(1, seconds - 5) * 1000,
      );
    } catch {
      setError('The photo could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, [slipId]);

  useEffect(() => {
    refreshes.current = 0;
    void loadPhoto();
    return () => {
      window.clearTimeout(timer.current);
    };
  }, [loadPhoto]);

  if (loading && !url) {
    return <Skeleton label="Loading photo" />;
  }
  if (error) {
    return (
      <ErrorState
        title="Could not load the photo"
        message={error}
        onRetry={() => {
          refreshes.current = 0;
          void loadPhoto();
        }}
      />
    );
  }
  if (!url) {
    return null;
  }
  return (
    <img
      className="my-slip-detail__photo"
      src={url}
      alt="Slip photo"
      onError={() => {
        if (refreshes.current >= 2) {
          setError('The photo could not be loaded.');
          return;
        }
        refreshes.current += 1;
        void loadPhoto();
      }}
    />
  );
}

function isChipStatus(status: string): status is SlipChipStatus {
  return (
    status === 'submitted' || status === 'verified' || status === 'queried' || status === 'voided'
  );
}

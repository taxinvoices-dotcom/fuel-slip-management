import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState, type FormEvent, type TouchEvent } from 'react';
import { Alert } from '../../components/Alert/Alert.tsx';
import { Button } from '../../components/Button/Button.tsx';
import { ErrorState } from '../../components/ErrorState/ErrorState.tsx';
import { Modal } from '../../components/Modal/Modal.tsx';
import { MoneyInput } from '../../components/MoneyInput/MoneyInput.tsx';
import { Select } from '../../components/Select/Select.tsx';
import { Skeleton } from '../../components/Skeleton/Skeleton.tsx';
import { StatusChip, type SlipChipStatus } from '../../components/StatusChip/StatusChip.tsx';
import { TextField } from '../../components/TextField/TextField.tsx';
import { ApiError, apiRequest } from '../../lib/api.ts';
import { formatRand } from '../../lib/formatRand.ts';
import { formatBusinessDate, formatSast, fuelLabel } from '../../lib/slipDisplay.ts';

export type FinanceSlipDetailData = {
  id: string;
  amount: string;
  fuelType: string;
  status: string;
  businessDate: string;
  uploadedAt: string;
  slipAt: string;
  driverName: string;
  vehicleId: string | null;
  vehicleRegistration: string | null;
  litres: string | null;
  slipNumber: string | null;
  notes: string | null;
  voidedAt: string | null;
  version: number;
};

type HistoryEvent = {
  at: string;
  actorName: string | null;
  actorRole: string | null;
  action: string;
  reason: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
};

type VehicleOption = { id: string; registration: string };

/**
 * WHY: the photo URL is requested only when this slip is opened, and it expires in 60 seconds.
 * The URL stays in this component. A failed image asks for a new link once.
 */
export function FinanceSlipDetail({
  slipId,
  vehicles,
  onChanged,
}: {
  slipId: string;
  vehicles: VehicleOption[];
  onChanged: () => void;
}) {
  const detail = useQuery({
    queryKey: ['finance-slip', slipId],
    queryFn: async () => {
      const response = await apiRequest(`/api/finance/slips/${slipId}`);
      return (await response.json()) as FinanceSlipDetailData;
    },
  });
  const history = useQuery({
    queryKey: ['finance-slip-history', slipId],
    queryFn: async () => {
      const response = await apiRequest(`/api/finance/slips/${slipId}/history`);
      return (await response.json()) as { events: HistoryEvent[] };
    },
  });

  if (detail.isPending) {
    return <Skeleton label="Loading slip" />;
  }
  if (detail.isError || !detail.data) {
    return (
      <ErrorState
        title="Could not load this slip"
        message={detail.error instanceof ApiError ? detail.error.message : 'Try again.'}
        onRetry={() => {
          void detail.refetch();
        }}
      />
    );
  }

  return (
    <article className="finance-slip-detail">
      <div className="finance-slip-detail__review">
        <SlipPhoto slipId={slipId} />
        <SlipFields slip={detail.data} />
      </div>
      <SlipActions
        slip={detail.data}
        vehicles={vehicles}
        onChanged={() => {
          void detail.refetch();
          void history.refetch();
          onChanged();
        }}
      />
      <section>
        <h2>History</h2>
        {history.isPending ? <Skeleton label="Loading history" /> : null}
        {history.isError ? (
          <ErrorState
            title="Could not load history"
            message={history.error instanceof ApiError ? history.error.message : 'Try again.'}
            onRetry={() => {
              void history.refetch();
            }}
          />
        ) : null}
        {history.data && history.data.events.length === 0 ? <p>No changes yet.</p> : null}
        {history.data && history.data.events.length > 0 ? (
          <ol className="finance-slip-detail__history">
            {history.data.events.map((event) => (
              <li key={`${event.at}-${event.action}`}>
                <p>
                  {event.actorName ?? 'Unknown'} · {actionLabel(event.action)}
                </p>
                <p>{formatSast(event.at)}</p>
                {event.reason ? <p>{event.reason}</p> : null}
                <p>{changeText(event)}</p>
              </li>
            ))}
          </ol>
        ) : null}
      </section>
    </article>
  );
}

function SlipFields({ slip }: { slip: FinanceSlipDetailData }) {
  const status = slip.voidedAt ? 'voided' : slip.status;
  return (
    <div className="finance-slip-detail__fields">
      <p>{slip.driverName}</p>
      <p>{slip.vehicleRegistration ?? 'No vehicle'}</p>
      <p className="finance-slip-detail__amount">{formatRand(slip.amount)}</p>
      <p>{fuelLabel(slip.fuelType)}</p>
      <p>{slip.litres ? `${slip.litres} litres` : 'Litres not recorded'}</p>
      <p>{slip.slipNumber ?? 'No slip number'}</p>
      <p>Business date {formatBusinessDate(slip.businessDate)}</p>
      <p>Slip time {formatSast(slip.slipAt)}</p>
      <p>Uploaded {formatSast(slip.uploadedAt)}</p>
      {isChipStatus(status) ? <StatusChip status={status} /> : null}
      {slip.status === 'queried' && slip.notes ? <Alert tone="error">{slip.notes}</Alert> : null}
    </div>
  );
}

function SlipPhoto({ slipId }: { slipId: string }) {
  const [url, setUrl] = useState<string | undefined>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | undefined>();
  const [zoom, setZoom] = useState(1);
  const pinch = useRef<number | null>(null);
  const refreshes = useRef(0);

  const loadPhoto = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const response = await apiRequest(`/api/finance/slips/${slipId}/photo-url`);
      const body = (await response.json()) as { url?: unknown };
      if (typeof body.url !== 'string' || body.url.length === 0) {
        throw new Error('missing url');
      }
      setUrl(body.url);
    } catch {
      setError('The photo could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, [slipId]);

  useEffect(() => {
    refreshes.current = 0;
    setZoom(1);
    void loadPhoto();
  }, [loadPhoto]);

  function onTouchStart(event: TouchEvent<HTMLImageElement>) {
    if (event.touches.length === 2) {
      pinch.current = touchDistance(event);
    }
  }

  function onTouchMove(event: TouchEvent<HTMLImageElement>) {
    if (event.touches.length !== 2 || pinch.current === null) {
      return;
    }
    const next = touchDistance(event);
    const ratio = next / pinch.current;
    pinch.current = next;
    setZoom((current) => Math.min(4, Math.max(1, current * ratio)));
  }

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
    <button
      type="button"
      className="finance-slip-detail__photo-button"
      onClick={() => {
        setZoom((current) => (current === 1 ? 2 : 1));
      }}
    >
      <img
        className="finance-slip-detail__photo"
        src={url}
        alt="Slip photo"
        style={{ transform: `scale(${zoom})` }}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onError={() => {
          if (refreshes.current >= 2) {
            setError('The photo could not be loaded.');
            return;
          }
          refreshes.current += 1;
          void loadPhoto();
        }}
      />
    </button>
  );
}

function SlipActions({
  slip,
  vehicles,
  onChanged,
}: {
  slip: FinanceSlipDetailData;
  vehicles: VehicleOption[];
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [queryOpen, setQueryOpen] = useState(false);
  const [correctOpen, setCorrectOpen] = useState(false);
  const [voidOpen, setVoidOpen] = useState(false);
  const [note, setNote] = useState('');
  const [reason, setReason] = useState('');
  const [voidReason, setVoidReason] = useState('');
  const [amount, setAmount] = useState(slip.amount);
  const [fuelType, setFuelType] = useState(slip.fuelType);
  const [vehicleId, setVehicleId] = useState(slip.vehicleId ?? '');
  const [litres, setLitres] = useState(slip.litres ?? '');
  const [slipNumber, setSlipNumber] = useState(slip.slipNumber ?? '');
  const [formError, setFormError] = useState<string | undefined>();
  const [conflict, setConflict] = useState<FinanceSlipDetailData | null>(null);

  useEffect(() => {
    setAmount(slip.amount);
    setFuelType(slip.fuelType);
    setVehicleId(slip.vehicleId ?? '');
    setLitres(slip.litres ?? '');
    setSlipNumber(slip.slipNumber ?? '');
  }, [slip]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setFormError(undefined);
    try {
      await action();
      setConflict(null);
      onChanged();
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === 'STALE_VERSION') {
        const next = staleSlip(caught.body);
        setConflict(next);
        setFormError(undefined);
        return;
      }
      setFormError(caught instanceof ApiError ? caught.message : 'Try again.');
    } finally {
      setBusy(false);
    }
  }

  if (slip.voidedAt) {
    return <p>This slip is voided.</p>;
  }

  return (
    <div className="finance-slip-detail__actions">
      {conflict ? (
        <div className="finance-slip-detail__conflict" role="alert">
          <p>This slip was changed by someone else</p>
          <p>
            Amount {formatRand(conflict.amount)}, {fuelLabel(conflict.fuelType)}, version{' '}
            {conflict.version}.
          </p>
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={() => {
              setAmount(conflict.amount);
              setFuelType(conflict.fuelType);
              setVehicleId(conflict.vehicleId ?? '');
              setLitres(conflict.litres ?? '');
              setSlipNumber(conflict.slipNumber ?? '');
              setCorrectOpen(true);
            }}
          >
            Use the new values and try again
          </Button>
        </div>
      ) : null}
      {formError && !queryOpen && !correctOpen && !voidOpen ? (
        <Alert tone="error">{formError}</Alert>
      ) : null}
      <Button
        type="button"
        variant="primary"
        disabled={busy}
        loading={busy}
        onClick={() => {
          void run(async () => {
            await apiRequest(`/api/finance/slips/${slip.id}/status`, {
              method: 'POST',
              body: JSON.stringify({ status: 'verified', expectedVersion: slip.version }),
            });
          });
        }}
      >
        Verify
      </Button>
      <Button
        type="button"
        variant="secondary"
        disabled={busy}
        onClick={() => {
          setFormError(undefined);
          setQueryOpen(true);
        }}
      >
        Query
      </Button>
      <Button
        type="button"
        variant="secondary"
        disabled={busy}
        onClick={() => {
          setFormError(undefined);
          setCorrectOpen(true);
        }}
      >
        Correct
      </Button>
      <Button
        type="button"
        variant="danger"
        disabled={busy}
        onClick={() => {
          setFormError(undefined);
          setVoidOpen(true);
        }}
      >
        Void
      </Button>

      <Modal open={queryOpen} title="Query this slip" onClose={() => setQueryOpen(false)}>
        {formError ? <Alert tone="error">{formError}</Alert> : null}
        <TextField
          id="query-note"
          label="Note for the driver"
          value={note}
          onChange={(event) => setNote(event.target.value)}
        />
        <Button
          type="button"
          variant="primary"
          disabled={busy}
          onClick={() => {
            if (note.trim().length < 5) {
              setFormError('Write a note of at least 5 characters.');
              return;
            }
            void run(async () => {
              await apiRequest(`/api/finance/slips/${slip.id}/status`, {
                method: 'POST',
                body: JSON.stringify({
                  status: 'queried',
                  note: note.trim(),
                  expectedVersion: slip.version,
                }),
              });
              setQueryOpen(false);
            });
          }}
        >
          Send query
        </Button>
      </Modal>

      <Modal open={correctOpen} title="Correct this slip" onClose={() => setCorrectOpen(false)}>
        <form
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            if (reason.trim().length < 5) {
              setFormError('Give a reason of at least 5 characters.');
              return;
            }
            void run(async () => {
              await apiRequest(`/api/finance/slips/${slip.id}`, {
                method: 'PATCH',
                body: JSON.stringify({
                  amount,
                  fuelType,
                  vehicleId: vehicleId === '' ? null : vehicleId,
                  litres: litres.trim() === '' ? null : litres.trim(),
                  slipNumber: slipNumber.trim() === '' ? null : slipNumber.trim(),
                  reason: reason.trim(),
                  expectedVersion: conflict?.version ?? slip.version,
                }),
              });
              setCorrectOpen(false);
              setReason('');
            });
          }}
        >
          {formError ? <Alert tone="error">{formError}</Alert> : null}
          <MoneyInput id="correct-amount" label="Amount" value={amount} onChange={setAmount} />
          <Select
            id="correct-fuel"
            label="Fuel type"
            value={fuelType}
            emptyLabel="Choose a fuel type"
            storageKey="fsms.finance.unused"
            options={[
              { value: 'petrol', label: 'Petrol' },
              { value: 'diesel', label: 'Diesel' },
            ]}
            onChange={setFuelType}
          />
          <Select
            id="correct-vehicle"
            label="Vehicle"
            value={vehicleId}
            emptyLabel="No vehicle"
            storageKey="fsms.finance.unused"
            options={vehicles.map((vehicle) => ({
              value: vehicle.id,
              label: vehicle.registration,
            }))}
            onChange={setVehicleId}
          />
          <TextField
            id="correct-litres"
            label="Litres"
            value={litres}
            onChange={(event) => setLitres(event.target.value)}
          />
          <TextField
            id="correct-slip-number"
            label="Slip number"
            value={slipNumber}
            onChange={(event) => setSlipNumber(event.target.value)}
          />
          <TextField
            id="correct-reason"
            label="Reason"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
          <Button type="submit" variant="primary" disabled={busy} loading={busy}>
            Save correction
          </Button>
        </form>
      </Modal>

      <Modal open={voidOpen} title="Void this slip" onClose={() => setVoidOpen(false)}>
        {formError ? <Alert tone="error">{formError}</Alert> : null}
        <p>Voiding keeps the slip and removes it from the totals.</p>
        <TextField
          id="void-reason"
          label="Reason"
          value={voidReason}
          onChange={(event) => setVoidReason(event.target.value)}
        />
        <Button
          type="button"
          variant="danger"
          disabled={busy}
          onClick={() => {
            if (voidReason.trim().length < 5) {
              setFormError('Give a reason of at least 5 characters.');
              return;
            }
            void run(async () => {
              await apiRequest(`/api/finance/slips/${slip.id}/void`, {
                method: 'POST',
                body: JSON.stringify({
                  reason: voidReason.trim(),
                  expectedVersion: slip.version,
                }),
              });
              setVoidOpen(false);
            });
          }}
        >
          Confirm void
        </Button>
      </Modal>
    </div>
  );
}

function staleSlip(body: unknown): FinanceSlipDetailData | null {
  if (typeof body !== 'object' || body === null || !('slip' in body)) {
    return null;
  }
  return body.slip as FinanceSlipDetailData;
}

function touchDistance(event: TouchEvent<HTMLImageElement>): number {
  const first = event.touches[0];
  const second = event.touches[1];
  if (!first || !second) {
    return 1;
  }
  return Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY);
}

function actionLabel(action: string): string {
  if (action === 'slip_corrected') {
    return 'Corrected';
  }
  if (action === 'slip_status_changed') {
    return 'Status changed';
  }
  if (action === 'slip_voided') {
    return 'Voided';
  }
  return action;
}

function changeText(event: HistoryEvent): string {
  const fields: { key: string; label: string }[] = [
    { key: 'amount', label: 'Amount' },
    { key: 'fuelType', label: 'Fuel' },
    { key: 'vehicleId', label: 'Vehicle' },
    { key: 'litres', label: 'Litres' },
    { key: 'slipNumber', label: 'Slip number' },
    { key: 'status', label: 'Status' },
    { key: 'notes', label: 'Note' },
  ];
  const parts: string[] = [];
  for (const field of fields) {
    const before = event.before?.[field.key];
    const after = event.after?.[field.key];
    if (before === after) {
      continue;
    }
    const from = displayChange(field.key, before);
    const to = displayChange(field.key, after);
    parts.push(`${field.label} ${from} to ${to}`);
  }
  return parts.length > 0 ? parts.join('. ') : 'Details updated';
}

function displayChange(key: string, value: unknown): string {
  if (value === null || value === undefined || value === '') {
    return 'none';
  }
  if (key === 'amount' && typeof value === 'string') {
    return formatRand(value);
  }
  if (key === 'fuelType' && typeof value === 'string') {
    return fuelLabel(value);
  }
  return String(value);
}

function isChipStatus(status: string): status is SlipChipStatus {
  return (
    status === 'submitted' || status === 'verified' || status === 'queried' || status === 'voided'
  );
}

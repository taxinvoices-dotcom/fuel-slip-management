import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Alert } from '../../components/Alert/Alert.tsx';
import { Button } from '../../components/Button/Button.tsx';
import { DataList } from '../../components/DataList/DataList.tsx';
import { ErrorState } from '../../components/ErrorState/ErrorState.tsx';
import { Modal } from '../../components/Modal/Modal.tsx';
import { OfflineBanner } from '../../components/OfflineBanner/OfflineBanner.tsx';
import { PageFrame } from '../../components/PageFrame/PageFrame.tsx';
import { SegmentChoice } from '../../components/SegmentChoice/SegmentChoice.tsx';
import { Skeleton } from '../../components/Skeleton/Skeleton.tsx';
import { TextField } from '../../components/TextField/TextField.tsx';
import { ApiError, apiRequest } from '../../lib/api.ts';
import { formatRand } from '../../lib/formatRand.ts';
import { johannesburgToday } from '../../lib/johannesburgDay.ts';
import { formatBusinessDate } from '../../lib/slipDisplay.ts';
import './FinanceCreditPage.css';

type CreditEntry = {
  id: string;
  type: 'top_up' | 'balance';
  amount: string;
  effectiveFrom: string;
  note: string | null;
  voidedAt: string | null;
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

/**
 * WHY: a balance snapshot replaces the running total from the start of the chosen day.
 * The help text says that, because a top-up and a snapshot look alike on the form and
 * a wrong choice would hide later slips from the remaining credit.
 */
export function FinanceCreditPage() {
  const [type, setType] = useState('top_up');
  const [amount, setAmount] = useState('');
  const [effectiveFrom, setEffectiveFrom] = useState(johannesburgToday);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | undefined>();
  const [voidId, setVoidId] = useState<string | null>(null);
  const [voidReason, setVoidReason] = useState('');

  const summary = useQuery({
    queryKey: ['finance-credit'],
    queryFn: async () => {
      const response = await apiRequest('/api/finance/credit/summary');
      return (await response.json()) as CreditSummary;
    },
  });
  const list = useQuery({
    queryKey: ['finance-credit-entries'],
    queryFn: async () => {
      const response = await apiRequest('/api/finance/credit');
      return (await response.json()) as { entries: CreditEntry[] };
    },
  });

  async function refresh() {
    await Promise.all([summary.refetch(), list.refetch()]);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setFormError(undefined);
    try {
      await apiRequest('/api/finance/credit', {
        method: 'POST',
        body: JSON.stringify({
          type,
          amount,
          effectiveFrom,
          ...(note.trim() === '' ? {} : { note: note.trim() }),
        }),
      });
      setAmount('');
      setNote('');
      await refresh();
    } catch (caught) {
      setFormError(caught instanceof ApiError ? caught.message : 'Try again.');
    } finally {
      setBusy(false);
    }
  }

  async function confirmVoid() {
    if (!voidId) {
      return;
    }
    if (voidReason.trim().length === 0) {
      setFormError('Give a reason for the void.');
      return;
    }
    setBusy(true);
    setFormError(undefined);
    try {
      await apiRequest(`/api/finance/credit/${voidId}/void`, {
        method: 'POST',
        body: JSON.stringify({ reason: voidReason.trim() }),
      });
      setVoidId(null);
      setVoidReason('');
      await refresh();
    } catch (caught) {
      setFormError(caught instanceof ApiError ? caught.message : 'Try again.');
    } finally {
      setBusy(false);
    }
  }

  const entries = list.data?.entries ?? [];

  return (
    <PageFrame title="Engen credit" className="finance-credit-page">
      <OfflineBanner />
      <CreditCard summary={summary} />
      <form className="finance-credit-page__form" onSubmit={(event) => void save(event)}>
        <SegmentChoice
          label="Entry type"
          name="credit-type"
          value={type}
          options={[
            { value: 'top_up', label: 'Top-up' },
            { value: 'balance', label: 'Balance snapshot' },
          ]}
          onChange={setType}
        />
        <p>A balance counts from the start of the date you choose</p>
        <TextField
          id="credit-amount"
          label="Amount"
          value={amount}
          onChange={(event) => setAmount(event.target.value)}
        />
        <TextField
          id="credit-date"
          label="Date"
          type="date"
          value={effectiveFrom}
          onChange={(event) => setEffectiveFrom(event.target.value)}
        />
        <TextField
          id="credit-note"
          label="Note"
          value={note}
          onChange={(event) => setNote(event.target.value)}
        />
        {formError ? <Alert tone="error">{formError}</Alert> : null}
        <Button type="submit" variant="primary" disabled={busy} loading={busy}>
          Save entry
        </Button>
      </form>

      {list.isPending ? <Skeleton label="Loading credit entries" /> : null}
      {list.isError ? (
        <ErrorState
          title="Could not load credit entries"
          message={list.error instanceof ApiError ? list.error.message : 'Try again.'}
          onRetry={() => {
            void list.refetch();
          }}
        />
      ) : null}
      {list.data && entries.length === 0 ? <p>No credit entries yet.</p> : null}
      {entries.length > 0 ? (
        <DataList
          caption="Credit entries"
          columns={[
            { key: 'date', header: 'Date' },
            { key: 'type', header: 'Type' },
            { key: 'amount', header: 'Amount' },
            { key: 'note', header: 'Note' },
            { key: 'action', header: 'Action' },
          ]}
          rows={entries.map((entry) => ({
            id: entry.id,
            cells: {
              date: formatBusinessDate(entry.effectiveFrom),
              type: entry.type === 'top_up' ? 'Top-up' : 'Balance snapshot',
              amount: formatRand(entry.amount),
              note: entry.voidedAt ? 'Voided' : (entry.note ?? ''),
              action: entry.voidedAt ? (
                'Voided'
              ) : (
                <Button
                  type="button"
                  variant="danger"
                  disabled={busy}
                  onClick={() => {
                    setVoidId(entry.id);
                    setVoidReason('');
                    setFormError(undefined);
                  }}
                >
                  Void
                </Button>
              ),
            },
          }))}
        />
      ) : null}

      <Modal
        open={voidId !== null}
        title="Void this credit entry"
        onClose={() => {
          if (!busy) {
            setVoidId(null);
          }
        }}
      >
        <p>Voiding keeps the entry and removes it from the remaining credit.</p>
        <TextField
          id="credit-void-reason"
          label="Reason"
          value={voidReason}
          onChange={(event) => setVoidReason(event.target.value)}
        />
        <Button
          type="button"
          variant="danger"
          disabled={busy}
          loading={busy}
          onClick={() => {
            void confirmVoid();
          }}
        >
          Confirm void
        </Button>
      </Modal>
    </PageFrame>
  );
}

function CreditCard({
  summary,
}: {
  summary: {
    isPending: boolean;
    isError: boolean;
    error: unknown;
    data?: CreditSummary;
    refetch: () => unknown;
  };
}) {
  const remaining = summary.data;
  return (
    <section className="finance-credit-page__card">
      <h2>Remaining credit</h2>
      {summary.isPending ? <Skeleton label="Loading credit" /> : null}
      {summary.isError ? (
        <ErrorState
          title="Could not load credit"
          message={summary.error instanceof ApiError ? summary.error.message : 'Try again.'}
          onRetry={() => {
            void summary.refetch();
          }}
        />
      ) : null}
      {remaining ? (
        <>
          <p
            className={
              remaining.overdrawn
                ? 'finance-credit-page__figure finance-credit-page__figure--overdrawn'
                : 'finance-credit-page__figure'
            }
          >
            {formatRand(remaining.remaining)}
          </p>
          {remaining.overdrawn ? <p className="finance-credit-page__overdrawn">Overdrawn</p> : null}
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

import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { PageFrame } from '../../components/PageFrame/PageFrame.tsx';
import { ApiError, apiRequest } from '../../lib/api.ts';
import './FinancePage.css';

const DEFAULT_POLL_MS = 15_000;

type ReviewState = {
  count: number | null;
  error?: string;
};

function reviewLabel(count: number): string {
  return count === 1 ? '1 slip awaiting review' : `${count} slips awaiting review`;
}

/**
 * WHY: the badge is a poll, not a websocket. Fifteen seconds is fresh enough for the
 * review queue and cheap enough to leave running. The count comes from the submitted
 * index, so this page does not load every slip to draw one number.
 */
export function FinancePage({ pollMs = DEFAULT_POLL_MS }: { pollMs?: number }) {
  const [state, setState] = useState<ReviewState>({ count: null });

  useEffect(() => {
    let stopped = false;
    const load = (): void => {
      apiRequest('/api/finance/alerts/summary')
        .then((response) => response.json() as Promise<{ awaitingReview?: unknown }>)
        .then((body) => {
          if (stopped) {
            return;
          }
          if (typeof body.awaitingReview !== 'number') {
            setState({ count: null, error: 'The review count could not be loaded.' });
            return;
          }
          setState({ count: body.awaitingReview });
        })
        .catch((error: unknown) => {
          if (stopped) {
            return;
          }
          const message =
            error instanceof ApiError ? error.message : 'The review count could not be loaded.';
          setState({ count: null, error: message });
        });
    };
    load();
    const timer = setInterval(load, pollMs);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [pollMs]);

  const count = state.count;
  return (
    <PageFrame
      className="finance-page"
      title="Finance"
      error={state.error}
      empty={count === 0 ? 'No slips are waiting for review.' : undefined}
    >
      {count === null && state.error === undefined ? (
        <p className="finance-page__status">Checking slips to review.</p>
      ) : null}
      {count !== null && count > 0 ? (
        <Link className="finance-page__badge" to="/finance/slips">
          {reviewLabel(count)}
        </Link>
      ) : null}
      <p className="finance-page__help">
        A top-up on the same date as a balance snapshot is already included in that snapshot and is
        not added again.
      </p>
    </PageFrame>
  );
}

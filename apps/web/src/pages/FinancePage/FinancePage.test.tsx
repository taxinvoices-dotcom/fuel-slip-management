import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router';
import { FinancePage } from './FinancePage.tsx';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('finance review badge', () => {
  it('polls the awaiting count and shows it as a link', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ awaitingReview: 2 }))
      .mockResolvedValue(jsonResponse({ awaitingReview: 1 }));
    vi.stubGlobal('fetch', fetchMock);

    render(
      <MemoryRouter>
        <FinancePage pollMs={20} />
      </MemoryRouter>,
    );

    expect(await screen.findByRole('link', { name: '2 slips awaiting review' })).toBeTruthy();
    expect(await screen.findByRole('link', { name: '1 slip awaiting review' })).toBeTruthy();
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    const first = fetchMock.mock.calls[0]?.[0];
    expect(first).toBe('/api/finance/alerts/summary');
  });

  it('shows the empty review queue', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ awaitingReview: 0 })));
    render(
      <MemoryRouter>
        <FinancePage pollMs={60_000} />
      </MemoryRouter>,
    );
    expect(await screen.findByText('No slips are waiting for review.')).toBeTruthy();
    expect(
      screen.getByText(
        'A top-up on the same date as a balance snapshot is already included in that snapshot and is not added again.',
      ),
    ).toBeTruthy();
  });

  it('shows the API error and stops the loading line', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse(
          {
            error: {
              code: 'INTERNAL',
              message: 'The review count could not be loaded.',
              requestId: 'abc',
            },
          },
          500,
        ),
      ),
    );
    render(
      <MemoryRouter>
        <FinancePage pollMs={60_000} />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText('The review count could not be loaded.')).toBeTruthy();
    expect(screen.queryByText('Checking slips to review.')).toBeNull();
  });
});

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FinanceCreditPage } from './FinanceCreditPage.tsx';

const entryId = '44444444-4444-4444-8444-444444444444';

const summary = {
  baselineType: 'balance',
  baselineDate: '2026-12-01',
  baselineAmount: '10000.00',
  topUpsSinceBaseline: '0.00',
  topUpCount: 0,
  slipsSinceBaseline: '850.50',
  slipCount: 1,
  remaining: '9149.50',
  overdrawn: false,
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <FinanceCreditPage />
    </QueryClientProvider>,
  );
}

describe('finance credit', () => {
  it('shows the balance help text and the remaining credit', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const path = String(input);
        if (path === '/api/finance/credit/summary') {
          return json(summary);
        }
        return json({
          entries: [
            {
              id: entryId,
              type: 'balance',
              amount: '10000.00',
              effectiveFrom: '2026-12-01',
              note: null,
              voidedAt: null,
            },
          ],
        });
      }),
    );
    renderPage();
    expect(await screen.findByText('R 9 149.50')).toBeTruthy();
    expect(screen.getByText('A balance counts from the start of the date you choose')).toBeTruthy();
    expect(screen.getAllByText('Balance snapshot').length).toBeGreaterThan(0);
  });

  it('asks for confirmation before voiding a credit entry', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === '/api/finance/credit/summary') {
        return json(summary);
      }
      if (path.endsWith('/void') && init?.method === 'POST') {
        return json({ id: entryId, voidedAt: '2026-12-23T10:00:00.000Z' });
      }
      return json({
        entries: [
          {
            id: entryId,
            type: 'top_up',
            amount: '500.00',
            effectiveFrom: '2026-12-20',
            note: null,
            voidedAt: null,
          },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();
    expect(await screen.findByRole('button', { name: 'Void' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Void' }));
    expect(screen.getByRole('dialog', { name: 'Void this credit entry' })).toBeTruthy();
    expect(fetchMock.mock.calls.some((call) => String(call[0]).endsWith('/void'))).toBe(false);
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Entered twice' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm void' }));
    await waitFor(() => {
      expect(fetchMock.mock.calls.some((call) => String(call[0]).endsWith('/void'))).toBe(true);
    });
  });
});

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FinancePage } from './FinancePage.tsx';

const driverId = '11111111-1111-4111-8111-111111111111';

const summary = {
  today: {
    from: '2026-12-23',
    to: '2026-12-23',
    label: 'Wed 23 Dec',
    amount: '12965.50',
    count: 3,
    queriedAmount: '53.19',
  },
  week: {
    from: '2026-12-21',
    to: '2026-12-27',
    label: 'Week of 21 Dec',
    amount: '20000.00',
    count: 8,
    queriedAmount: '53.19',
  },
  month: {
    from: '2026-12-01',
    to: '2026-12-31',
    label: 'December 2026',
    amount: '40000.00',
    count: 20,
    queriedAmount: '100.00',
  },
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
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
      <MemoryRouter>
        <FinancePage pollMs={20} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function stubFinance(creditRemaining = '1500.00', overdrawn = false) {
  const fetchMock = vi.fn(async (input: string) => {
    const path = String(input);
    if (path.startsWith('/api/finance/filters')) {
      return json({
        drivers: [{ id: driverId, name: 'Driver A' }],
        vehicles: [{ id: '22222222-2222-4222-8222-222222222222', registration: 'CA123-456' }],
      });
    }
    if (path.startsWith('/api/finance/totals/summary')) {
      return json(summary);
    }
    if (path.startsWith('/api/finance/credit/summary')) {
      return json({
        baselineType: 'balance',
        baselineDate: '2026-12-01',
        baselineAmount: '5000.00',
        topUpsSinceBaseline: '0.00',
        topUpCount: 0,
        slipsSinceBaseline: '3500.00',
        slipCount: 4,
        remaining: creditRemaining,
        overdrawn,
      });
    }
    if (path.startsWith('/api/finance/totals/series')) {
      return json({ points: [{ start: '2026-12-23', amount: '12965.50' }] });
    }
    if (path.startsWith('/api/finance/slips')) {
      return json({
        slips: [
          {
            id: '33333333-3333-4333-8333-333333333333',
            amount: '850.50',
            fuelType: 'diesel',
            status: 'submitted',
            businessDate: '2026-12-23',
            driverName: 'Driver A',
            vehicleRegistration: 'CA123-456',
          },
        ],
      });
    }
    if (path.startsWith('/api/finance/alerts/summary')) {
      return json({ awaitingReview: 2 });
    }
    return json({ error: { code: 'NOT_FOUND', message: 'missing', requestId: 'x' } }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('finance home', () => {
  it('formats summary amounts without changing the cents', async () => {
    stubFinance();
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Today' })).toBeTruthy();
    expect(screen.getAllByText('R 12 965.50').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Queried R 53.19').length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: '2 slips awaiting review' }).getAttribute('href')).toBe(
      '/finance/slips?status=submitted',
    );
  });

  it('shows overdrawn credit in the negative state', async () => {
    stubFinance('-250.00', true);
    renderPage();
    expect(await screen.findByText('R -250.00')).toBeTruthy();
    expect(screen.getByText('Overdrawn')).toBeTruthy();
  });

  it('refetches the summary when a filter changes', async () => {
    const fetchMock = stubFinance();
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Today' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Driver'), { target: { value: driverId } });
    await vi.waitFor(() => {
      expect(
        fetchMock.mock.calls.some((call) =>
          String(call[0]).includes(`/api/finance/totals/summary?driverId=${driverId}`),
        ),
      ).toBe(true);
    });
  });

  it('keeps the today total when credit fails', async () => {
    const fetchMock = stubFinance();
    fetchMock.mockImplementation(async (input: string) => {
      const path = String(input);
      if (path.startsWith('/api/finance/credit/summary')) {
        return json(
          { error: { code: 'INTERNAL', message: 'Credit is down.', requestId: 'x' } },
          500,
        );
      }
      if (path.startsWith('/api/finance/filters')) {
        return json({
          drivers: [{ id: driverId, name: 'Driver A' }],
          vehicles: [{ id: '22222222-2222-4222-8222-222222222222', registration: 'CA123-456' }],
        });
      }
      if (path.startsWith('/api/finance/totals/summary')) {
        return json(summary);
      }
      if (path.startsWith('/api/finance/totals/series')) {
        return json({ points: [{ start: '2026-12-23', amount: '12965.50' }] });
      }
      if (path.startsWith('/api/finance/slips')) {
        return json({ slips: [] });
      }
      if (path.startsWith('/api/finance/alerts/summary')) {
        return json({ awaitingReview: 2 });
      }
      return json({ error: { code: 'NOT_FOUND', message: 'missing', requestId: 'x' } }, 404);
    });
    renderPage();
    expect(await screen.findByText('Could not load credit')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Today' })).toBeTruthy();
    expect(screen.getAllByText('R 12 965.50').length).toBeGreaterThan(0);
  });

  it('pauses review polling while the tab is hidden', async () => {
    vi.useFakeTimers();
    const fetchMock = stubFinance();
    renderPage();
    await vi.waitFor(() => {
      expect(screen.getByRole('link', { name: '2 slips awaiting review' })).toBeTruthy();
    });
    const before = fetchMock.mock.calls.filter((call) =>
      String(call[0]).includes('/api/finance/alerts/summary'),
    ).length;
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(80);
    const hidden = fetchMock.mock.calls.filter((call) =>
      String(call[0]).includes('/api/finance/alerts/summary'),
    ).length;
    expect(hidden).toBe(before);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => {
      const visible = fetchMock.mock.calls.filter((call) =>
        String(call[0]).includes('/api/finance/alerts/summary'),
      ).length;
      expect(visible).toBeGreaterThan(hidden);
    });
  });
});

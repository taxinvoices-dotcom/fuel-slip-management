import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FinanceSlipsPage } from './FinanceSlipsPage.tsx';

const slipId = '33333333-3333-4333-8333-333333333333';
const driverId = '11111111-1111-4111-8111-111111111111';

const listSlip = {
  id: slipId,
  amount: '850.50',
  fuelType: 'diesel',
  status: 'submitted',
  businessDate: '2026-12-23',
  driverName: 'Driver A',
  vehicleRegistration: 'CA123-456',
  voidedAt: null,
};

const detailSlip = {
  ...listSlip,
  uploadedAt: '2026-12-23T10:00:00.000Z',
  slipAt: '2026-12-23T09:30:00.000Z',
  driverId,
  vehicleId: null,
  litres: '40.00',
  slipNumber: 'A1',
  notes: null,
  version: 1,
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function LocationSearch() {
  const location = useLocation();
  return <p>{location.search}</p>;
}

function renderPage(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <LocationSearch />
        <Routes>
          <Route path="/finance/slips" element={<FinanceSlipsPage />} />
          <Route path="/finance/slips/:id" element={<FinanceSlipsPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function stubFetch(handler: (path: string, init?: RequestInit) => Response | Promise<Response>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(String(input), init),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('finance slips', () => {
  it('asks for submitted slips when the review badge opens the list', async () => {
    const fetchMock = stubFetch((path) => {
      if (path.startsWith('/api/finance/filters')) {
        return json({ drivers: [], vehicles: [] });
      }
      return json({
        slips: [listSlip],
        nextCursor: null,
        filteredTotal: { amount: '850.50', count: 1 },
      });
    });
    renderPage('/finance/slips?status=submitted');
    expect(await screen.findByText('R 850.50')).toBeTruthy();
    expect(screen.getByText('Showing slips waiting for review.')).toBeTruthy();
    expect(screen.getByText('Total for these results: R 850.50 · 1 slips')).toBeTruthy();
    expect(
      fetchMock.mock.calls.some(
        (call) =>
          String(call[0]) === '/api/finance/slips?status=submitted&includeFilteredTotal=true',
      ),
    ).toBe(true);
  });

  it('round-trips filters through the URL', async () => {
    const fetchMock = stubFetch((path) => {
      if (path.startsWith('/api/finance/filters')) {
        return json({
          drivers: [{ id: driverId, name: 'Driver A' }],
          vehicles: [],
        });
      }
      return json({
        slips: [listSlip],
        nextCursor: null,
        filteredTotal: { amount: '850.50', count: 1 },
      });
    });
    renderPage('/finance/slips?fuelType=diesel&status=submitted');
    expect(await screen.findByDisplayValue('Diesel')).toBeTruthy();
    expect(screen.getByDisplayValue('Submitted')).toBeTruthy();
    expect(await screen.findByRole('option', { name: 'Driver A' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Driver'), { target: { value: driverId } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => {
      expect(screen.getByText(new RegExp(`driverId=${driverId}`))).toBeTruthy();
    });
    expect(screen.getByText(/fuelType=diesel/)).toBeTruthy();
    expect(
      fetchMock.mock.calls.some((call) => String(call[0]).includes(`driverId=${driverId}`)),
    ).toBe(true);
  }, 15_000);

  it('requires a reason on the correction form', async () => {
    const fetchMock = stubFetch((path) => {
      if (path.startsWith('/api/finance/filters')) {
        return json({ drivers: [], vehicles: [] });
      }
      if (path.endsWith('/history')) {
        return json({ events: [] });
      }
      if (path.endsWith('/photo-url')) {
        return json({ url: 'https://photos.example/slip.jpg', expiresInSeconds: 60 });
      }
      if (path === `/api/finance/slips/${slipId}`) {
        return json(detailSlip);
      }
      return json({ slips: [listSlip], nextCursor: null });
    });
    renderPage(`/finance/slips/${slipId}`);
    expect(await screen.findByRole('button', { name: 'Correct' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Correct' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save correction' }));
    expect(await screen.findByText('Give a reason of at least 5 characters.')).toBeTruthy();
    expect(fetchMock.mock.calls.some((call) => call[1]?.method === 'PATCH')).toBe(false);
  });

  it('shows the conflict view when the slip version is stale', async () => {
    stubFetch((path, init) => {
      if (path.startsWith('/api/finance/filters')) {
        return json({ drivers: [], vehicles: [] });
      }
      if (path.endsWith('/history')) {
        return json({ events: [] });
      }
      if (path.endsWith('/photo-url')) {
        return json({ url: 'https://photos.example/slip.jpg', expiresInSeconds: 60 });
      }
      if (path === `/api/finance/slips/${slipId}` && init?.method === 'PATCH') {
        return json(
          {
            error: {
              code: 'STALE_VERSION',
              message: 'This slip was saved by someone else. Reload it and try again.',
              requestId: 'req-stale',
            },
            slip: { ...detailSlip, amount: '900.00', version: 2 },
          },
          409,
        );
      }
      if (path === `/api/finance/slips/${slipId}`) {
        return json(detailSlip);
      }
      return json({ slips: [listSlip], nextCursor: null });
    });
    renderPage(`/finance/slips/${slipId}`);
    expect(await screen.findByRole('button', { name: 'Correct' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Correct' }));
    fireEvent.change(screen.getByLabelText('Reason'), {
      target: { value: 'The photo shows 900.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save correction' }));
    expect(await screen.findByText('This slip was changed by someone else')).toBeTruthy();
    expect(screen.getByText(/Amount R 900.00/)).toBeTruthy();
  });

  it('asks for confirmation before voiding a slip', async () => {
    const fetchMock = stubFetch((path) => {
      if (path.startsWith('/api/finance/filters')) {
        return json({ drivers: [], vehicles: [] });
      }
      if (path.endsWith('/history')) {
        return json({ events: [] });
      }
      if (path.endsWith('/photo-url')) {
        return json({ url: 'https://photos.example/slip.jpg', expiresInSeconds: 60 });
      }
      if (path === `/api/finance/slips/${slipId}`) {
        return json(detailSlip);
      }
      return json({ slips: [listSlip], nextCursor: null });
    });
    renderPage(`/finance/slips/${slipId}`);
    expect(await screen.findByRole('button', { name: 'Void' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Void' }));
    expect(screen.getByRole('dialog', { name: 'Void this slip' })).toBeTruthy();
    expect(fetchMock.mock.calls.some((call) => String(call[0]).endsWith('/void'))).toBe(false);
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Duplicate slip.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm void' }));
    await waitFor(() => {
      expect(fetchMock.mock.calls.some((call) => String(call[0]).endsWith('/void'))).toBe(true);
    });
  });

  it('passes the current filters to the export', async () => {
    URL.createObjectURL = vi.fn(() => 'blob:export');
    URL.revokeObjectURL = vi.fn();
    const fetchMock = stubFetch((path) => {
      if (path.startsWith('/api/finance/filters')) {
        return json({ drivers: [], vehicles: [] });
      }
      if (path.startsWith('/api/finance/export')) {
        return new Response('date,amount', {
          status: 200,
          headers: { 'Content-Type': 'text/csv' },
        });
      }
      return json({
        slips: [listSlip],
        nextCursor: null,
        filteredTotal: { amount: '850.50', count: 1 },
      });
    });
    renderPage('/finance/slips?fuelType=diesel&status=submitted');
    expect(await screen.findByText('R 850.50')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'CSV' }));
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          (call) =>
            String(call[0]) === '/api/finance/export?fuelType=diesel&status=submitted&format=csv',
        ),
      ).toBe(true);
    });
  });
});

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FinanceSlipsPage } from './FinanceSlipsPage.tsx';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('finance slips', () => {
  it('asks for submitted slips when the review badge opens the list', async () => {
    const fetchMock = vi.fn(async (_input: string) =>
      json({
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
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/finance/slips?status=submitted']}>
          <FinanceSlipsPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByText('R 850.50')).toBeTruthy();
    expect(screen.getByText('Showing slips waiting for review.')).toBeTruthy();
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('/api/finance/slips?status=submitted');
  });
});

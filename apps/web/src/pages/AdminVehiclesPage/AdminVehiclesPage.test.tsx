import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminVehiclesPage } from './AdminVehiclesPage.tsx';

const vehicle = {
  id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  registration: 'CA123456',
  description: 'White bakkie',
  isActive: true,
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

describe('admin vehicles', () => {
  it('asks for confirmation before deactivating a vehicle', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith('/deactivate') && init?.method === 'POST') {
        return new Response(null, { status: 204 });
      }
      return json({ vehicles: [vehicle], nextCursor: null });
    });
    vi.stubGlobal('fetch', fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <AdminVehiclesPage />
      </QueryClientProvider>,
    );
    expect(await screen.findByText('CA123456')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Deactivate' }));
    expect(screen.getByRole('dialog', { name: 'Deactivate this vehicle' })).toBeTruthy();
    expect(fetchMock.mock.calls.some((call) => String(call[0]).endsWith('/deactivate'))).toBe(
      false,
    );
  }, 15_000);
});

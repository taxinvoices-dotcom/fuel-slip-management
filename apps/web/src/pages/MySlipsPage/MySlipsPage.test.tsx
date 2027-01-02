import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { openDB } from 'idb';
import type { ReactElement } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetSendQueueForTests } from '../../lib/sendQueue.ts';
import { MySlipDetailPage } from '../MySlipDetailPage/MySlipDetailPage.tsx';
import { MySlipsPage } from './MySlipsPage.tsx';

const ownSlip = {
  id: '11111111-1111-4111-8111-111111111111',
  amount: '850.50',
  fuelType: 'diesel',
  status: 'submitted',
  uploadedAt: '2026-12-23T10:00:00.000Z',
  businessDate: '2026-12-23',
  vehicleRegistration: 'CA123-456',
};

const laterSlip = {
  ...ownSlip,
  id: '22222222-2222-4222-8222-222222222222',
  amount: '120.00',
  vehicleRegistration: null,
};

beforeEach(async () => {
  await resetSendQueueForTests();
});

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await resetSendQueueForTests();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function renderPage(ui: ReactElement, path = '/my-slips') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/my-slips" element={ui} />
          <Route path="/my-slips/:id" element={ui} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('my slips', () => {
  it('renders the driver list', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ slips: [ownSlip], nextCursor: null })));
    renderPage(<MySlipsPage />);
    expect(await screen.findByText('R 850.50')).toBeTruthy();
    expect(screen.getByText('Diesel')).toBeTruthy();
    expect(screen.getByText('CA123-456')).toBeTruthy();
    expect(screen.getByText('Submitted')).toBeTruthy();
  });

  it('appends the next page when Load more is tapped', async () => {
    const fetchMock = vi.fn(async (input: string) => {
      if (String(input).includes('cursor=')) {
        return json({ slips: [laterSlip], nextCursor: null });
      }
      return json({ slips: [ownSlip], nextCursor: 'cursor-2' });
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage(<MySlipsPage />);
    expect(await screen.findByText('R 850.50')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('R 120.00')).toBeTruthy();
    expect(screen.getByText('R 850.50')).toBeTruthy();
    expect(fetchMock.mock.calls.some((call) => String(call[0]).includes('cursor=cursor-2'))).toBe(
      true,
    );
  });

  it('shows queued slips before the server list', async () => {
    const db = await openDB('fsms-slip-queue', 1, {
      upgrade(database) {
        database.createObjectStore('items', { keyPath: 'id' });
      },
    });
    await db.put('items', {
      id: '33333333-3333-4333-8333-333333333333',
      photoBytes: new Uint8Array([1]).buffer,
      photoType: 'image/jpeg',
      fields: { amount: '12.00', fuelType: 'petrol' },
      createdAt: '2026-12-23T11:00:00.000Z',
      attempts: 0,
      state: 'pending',
    });
    db.close();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ slips: [ownSlip], nextCursor: null })));
    renderPage(<MySlipsPage />);
    expect(await screen.findByRole('heading', { name: 'Waiting to send' })).toBeTruthy();
    expect(await screen.findByText('R 850.50')).toBeTruthy();
    const waiting = screen.getByRole('heading', { name: 'Waiting to send' });
    const sent = screen.getByText('R 850.50');
    expect(waiting.compareDocumentPosition(sent) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('requests a new photo link when the image fails', async () => {
    let photoCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const path = String(input);
        if (path.endsWith('/photo-url')) {
          photoCalls += 1;
          return json({
            url: photoCalls === 1 ? 'http://photos.example/expired' : 'http://photos.example/fresh',
            expiresInSeconds: 60,
          });
        }
        return json({ ...ownSlip, notes: null });
      }),
    );
    renderPage(<MySlipDetailPage />, `/my-slips/${ownSlip.id}`);
    const image = await screen.findByRole('img', { name: 'Slip photo' });
    expect(image.getAttribute('src')).toBe('http://photos.example/expired');
    fireEvent.error(image);
    expect(await screen.findByRole('img', { name: 'Slip photo' })).toHaveProperty(
      'src',
      'http://photos.example/fresh',
    );
    expect(photoCalls).toBe(2);
  });
});

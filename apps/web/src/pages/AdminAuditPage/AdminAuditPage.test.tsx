import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminAuditPage } from './AdminAuditPage.tsx';

const actorId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const eventId = '42';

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

describe('admin audit', () => {
  it('sends the audit filters and shows before and after as key value pairs', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.startsWith('/api/admin/users')) {
        return json({
          users: [
            {
              id: actorId,
              name: 'Admin One',
              email: 'admin.one@example.com',
              phone: null,
              role: 'admin',
              isActive: true,
              mustChangePassword: false,
              totpEnabled: true,
            },
          ],
          nextCursor: null,
        });
      }
      if (path === `/api/admin/audit/${eventId}`) {
        return json({
          event: {
            id: eventId,
            at: '2026-12-23T10:00:00.000Z',
            actorId,
            actorName: 'Admin One',
            actorRole: 'admin',
            action: 'user_updated',
            entityType: 'user',
            entityId: actorId,
            reason: null,
            before: { name: 'Admin One', role: 'admin' },
            after: { name: 'Admin Two', role: 'admin' },
          },
        });
      }
      return json({
        events: [
          {
            id: eventId,
            at: '2026-12-23T10:00:00.000Z',
            actorId,
            actorName: 'Admin One',
            actorRole: 'admin',
            action: 'user_updated',
            entityType: 'user',
            entityId: actorId,
            reason: null,
          },
        ],
        nextCursor: null,
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <AdminAuditPage />
      </QueryClientProvider>,
    );
    expect((await screen.findAllByText('user_updated')).length).toBeGreaterThan(0);
    fireEvent.change(screen.getByLabelText('Person'), { target: { value: actorId } });
    fireEvent.change(screen.getByLabelText('Action'), { target: { value: 'user_created' } });
    fireEvent.change(screen.getByLabelText('Record'), { target: { value: 'user' } });
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-12-23' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-12-23' } });
    fireEvent.submit(screen.getByRole('button', { name: 'Apply filters' }).closest('form')!);
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some((call) =>
          String(call[0]).includes(
            '/api/admin/audit?actor=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa&action=user_created&entity=user',
          ),
        ),
      ).toBe(true);
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Show changes' }));
    expect(await screen.findByText('Admin Two')).toBeTruthy();
    expect(screen.getByText('Before')).toBeTruthy();
    expect(screen.getByText('After')).toBeTruthy();
  }, 15_000);
});

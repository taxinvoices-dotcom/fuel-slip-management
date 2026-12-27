import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminUsersPage } from './AdminUsersPage.tsx';

const actorId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const otherAdminId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const driverId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

vi.mock('../../auth/AuthProvider.tsx', () => ({
  useAuth: () => ({
    user: {
      id: actorId,
      name: 'Admin One',
      role: 'admin',
      mustChangePassword: false,
      mfaRequired: true,
      mfaEnrolled: true,
    },
  }),
}));

const actor = {
  id: actorId,
  name: 'Admin One',
  email: 'admin.one@example.com',
  phone: null,
  role: 'admin',
  isActive: true,
  mustChangePassword: false,
  totpEnabled: true,
};

const otherAdmin = {
  ...actor,
  id: otherAdminId,
  name: 'Admin Two',
  email: 'admin.two@example.com',
};

const driver = {
  ...actor,
  id: driverId,
  name: 'Driver One',
  email: 'driver.one@example.com',
  role: 'driver',
  totpEnabled: false,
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
      <AdminUsersPage />
    </QueryClientProvider>,
  );
}

describe('admin users', () => {
  it('shows the one-time password once and drops it after closing', async () => {
    const password = 'OneTimePassword12';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = String(input);
        if (path === '/api/admin/users' && init?.method === 'POST') {
          return json({ user: driver, password }, 201);
        }
        return json({ users: [actor, otherAdmin], nextCursor: null });
      }),
    );
    renderPage();
    expect(await screen.findByRole('button', { name: 'Add user' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add user' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Driver One' } });
    fireEvent.change(screen.getByLabelText('Email'), {
      target: { value: 'driver.one@example.com' },
    });
    fireEvent.submit(screen.getByRole('button', { name: 'Create user' }).closest('form')!);
    expect(await screen.findByText(password)).toBeTruthy();
    expect(screen.getByText('This is shown only once')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => {
      expect(screen.queryByText(password)).toBeNull();
    });
    expect(screen.queryByText('This is shown only once')).toBeNull();
  }, 15_000);

  it('shows the last-admin message when the server still rejects the change', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = String(input);
        if (path.endsWith('/disable') && init?.method === 'POST') {
          return json(
            {
              error: {
                code: 'LAST_ADMIN',
                message: 'The last active admin cannot be removed.',
                requestId: 'req-1',
              },
            },
            409,
          );
        }
        return json({ users: [actor, otherAdmin, driver], nextCursor: null });
      }),
    );
    renderPage();
    expect((await screen.findAllByRole('button', { name: 'Disable' })).length).toBeGreaterThan(0);
    fireEvent.click(screen.getAllByRole('button', { name: 'Disable' })[0]!);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm disable' }));
    expect(await screen.findByText('The last active admin cannot be removed.')).toBeTruthy();
  });

  it('does not offer disable on the signed-in account', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ users: [actor], nextCursor: null })),
    );
    renderPage();
    expect(await screen.findByText('Admin One')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Disable' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Change role' })).toBeNull();
  });
});

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from './App.tsx';
import { resetAppQueryClientForTests } from './providers.tsx';

afterEach(() => {
  cleanup();
  resetAppQueryClientForTests();
  vi.unstubAllGlobals();
  window.history.pushState({}, '', '/');
});

describe('router', () => {
  it('renders the login page', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: { code: 'UNAUTHENTICATED', message: 'Sign in again.', requestId: 'r1' },
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy();
  }, 15_000);

  it('sends a driver who opens /admin back to the slip form', async () => {
    window.history.pushState({}, '', '/admin');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const path =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (path.includes('/api/auth/me')) {
          return new Response(
            JSON.stringify({
              id: '11111111-1111-4111-8111-111111111111',
              name: 'Dev Driver 01',
              role: 'driver',
              mustChangePassword: false,
              mfaRequired: false,
              mfaEnrolled: false,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ vehicles: [], slips: [], items: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Send a slip' })).toBeTruthy();
  }, 15_000);
});

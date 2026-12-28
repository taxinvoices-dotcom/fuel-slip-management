import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LoginPage } from '../pages/LoginPage/LoginPage.tsx';
import { MfaSetupPage } from '../pages/MfaSetupPage/MfaSetupPage.tsx';
import { apiRequest } from '../lib/api.ts';
import { clearMfaSetup, startMfaSetup } from './api.ts';
import { AuthProvider } from './AuthProvider.tsx';
import { afterAuthPath, lockMessage, safeNextPath } from './paths.ts';
import { RequireRole } from './RequireRole.tsx';
import { SessionEndedRedirect } from './SessionEndedRedirect.tsx';
import type { AuthUser } from './types.ts';

afterEach(() => {
  cleanup();
  clearMfaSetup();
  vi.unstubAllGlobals();
});

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function driver(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    id: 'd1',
    name: 'Dev Driver 01',
    role: 'driver',
    mustChangePassword: false,
    mfaRequired: false,
    mfaEnrolled: false,
    ...overrides,
  };
}

function finance(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    id: 'f1',
    name: 'Dev Finance One',
    role: 'finance',
    mustChangePassword: false,
    mfaRequired: true,
    mfaEnrolled: true,
    ...overrides,
  };
}

function renderAuth(ui: ReactElement, path = '/') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <AuthProvider>
        <MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>
      </AuthProvider>
    </QueryClientProvider>,
  );
}

describe('auth redirects', () => {
  it('sends each finished role to its home screen', () => {
    expect(afterAuthPath(driver(), true)).toBe('/submit');
    expect(afterAuthPath(finance(), true)).toBe('/finance');
    expect(
      afterAuthPath(
        {
          id: 'a1',
          name: 'Dev Admin',
          role: 'admin',
          mustChangePassword: false,
          mfaRequired: true,
          mfaEnrolled: true,
        },
        true,
      ),
    ).toBe('/admin/users');
  });

  it('sends a password change, enrolment, and challenge before the home screen', () => {
    expect(afterAuthPath(driver({ mustChangePassword: true }), true)).toBe('/change-password');
    expect(afterAuthPath(finance({ mfaEnrolled: false }), false)).toBe('/mfa/setup');
    expect(afterAuthPath(finance(), false)).toBe('/mfa/challenge');
  });

  it('ignores an open redirect in next', () => {
    expect(safeNextPath('https://evil.example')).toBeUndefined();
    expect(safeNextPath('//evil.example')).toBeUndefined();
    expect(afterAuthPath(driver(), true, 'https://evil.example')).toBe('/submit');
  });

  it('sends a signed-out visitor from a driver page to login', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          json(
            { error: { code: 'UNAUTHENTICATED', message: 'Sign in again.', requestId: 'r1' } },
            401,
          ),
        ),
    );
    renderAuth(
      <Routes>
        <Route
          path="/submit"
          element={
            <RequireRole roles={['driver']}>
              <p>Submit a slip</p>
            </RequireRole>
          }
        />
        <Route path="/login" element={<p>Sign in page</p>} />
      </Routes>,
      '/submit',
    );
    expect(await screen.findByText('Sign in page')).toBeTruthy();
  });

  it('sends a driver who opens finance back to submit', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(driver())));
    renderAuth(
      <Routes>
        <Route
          path="/finance"
          element={
            <RequireRole roles={['finance']}>
              <p>Finance home</p>
            </RequireRole>
          }
        />
        <Route path="/submit" element={<p>Driver home</p>} />
      </Routes>,
      '/finance',
    );
    expect(await screen.findByText('Driver home')).toBeTruthy();
  });
});

describe('session and lock messages', () => {
  it('shows the server message after a failed sign-in', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string) => {
        if (path === '/api/auth/me') {
          return json(
            { error: { code: 'UNAUTHENTICATED', message: 'Sign in again.', requestId: 'r1' } },
            401,
          );
        }
        return json(
          {
            error: {
              code: 'INVALID_CREDENTIALS',
              message: 'Email or password is incorrect. Check both and try again.',
              requestId: 'r2',
            },
          },
          401,
        );
      }),
    );
    renderAuth(<LoginPage />, '/login');
    fireEvent.change(await screen.findByLabelText('Email'), {
      target: { value: 'driver01@dev.example' },
    });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'wrong-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(
      await screen.findByText('Email or password is incorrect. Check both and try again.'),
    ).toBeTruthy();
  });

  it('shows the lock message with minutes remaining', async () => {
    expect(lockMessage(60)).toBe('This account is locked. Try again in 1 minute.');
    expect(lockMessage(90)).toBe('This account is locked. Try again in 2 minutes.');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string) => {
        if (path === '/api/auth/me') {
          return json(
            { error: { code: 'UNAUTHENTICATED', message: 'Sign in again.', requestId: 'r1' } },
            401,
          );
        }
        return json(
          {
            error: {
              code: 'INVALID_CREDENTIALS',
              message: 'Email or password is incorrect. Check both and try again.',
              requestId: 'r2',
            },
          },
          429,
          { 'Retry-After': '120' },
        );
      }),
    );
    renderAuth(<LoginPage />, '/login');
    fireEvent.change(await screen.findByLabelText('Email'), {
      target: { value: 'driver01@dev.example' },
    });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'wrong-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('This account is locked. Try again in 2 minutes.')).toBeTruthy();
  });

  it('sends a signed-in screen to login when the API returns 401', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string) => {
        if (path === '/api/auth/me') {
          return json(driver());
        }
        return json(
          { error: { code: 'SESSION_EXPIRED', message: 'Sign in again.', requestId: 'r3' } },
          401,
        );
      }),
    );
    renderAuth(
      <>
        <SessionEndedRedirect />
        <Routes>
          <Route
            path="/submit"
            element={
              <button
                type="button"
                onClick={() => {
                  void apiRequest('/api/slips/mine').catch(() => undefined);
                }}
              >
                Load slips
              </button>
            }
          />
          <Route path="/login" element={<LoginPage />} />
        </Routes>
      </>,
      '/submit',
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Load slips' }));
    expect(await screen.findByText('Your session ended. Sign in again.')).toBeTruthy();
  });
});

describe('backup codes', () => {
  it('blocks Continue until the saved checkbox is ticked', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string) => {
        if (path === '/api/auth/me') {
          return json(finance({ mfaEnrolled: false }));
        }
        if (path === '/api/vehicles/active') {
          return json(
            {
              error: {
                code: 'MFA_ENROLMENT_REQUIRED',
                message: 'Enrol an authenticator before continuing.',
                requestId: 'r4',
              },
            },
            403,
          );
        }
        if (path === '/api/auth/mfa/setup') {
          return json({
            qrCode: 'data:image/png;base64,aaa',
            otpauthUrl: 'otpauth://totp/Fuel%20Slips:finance?secret=ABC123&issuer=Fuel%20Slips',
          });
        }
        if (path === '/api/auth/mfa/verify') {
          return json({ backupCodes: ['AAAA1111', 'BBBB2222'] });
        }
        return json({});
      }),
    );
    renderAuth(<MfaSetupPage />, '/mfa/setup');
    fireEvent.change(await screen.findByLabelText('6-digit code'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    const continueButton = await screen.findByRole('button', { name: 'Continue' });
    expect(continueButton).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByLabelText('I have saved these'));
    expect(screen.getByRole('button', { name: 'Continue' })).toHaveProperty('disabled', false);
  });

  it('starts authenticator setup once when the page asks twice', async () => {
    const fetchMock = vi.fn(async () =>
      json({
        qrCode: 'data:image/png;base64,aaa',
        otpauthUrl: 'otpauth://totp/Fuel%20Slips:finance?secret=ABC123&issuer=Fuel%20Slips',
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const [first, second] = await Promise.all([startMfaSetup(), startMfaSetup()]);
    expect(first.secret).toBe('ABC123');
    expect(second.secret).toBe('ABC123');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

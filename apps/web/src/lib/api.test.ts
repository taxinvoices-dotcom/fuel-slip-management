import { describe, expect, it } from 'vitest';
import { ApiError, apiRequest } from './api.ts';

describe('apiRequest', () => {
  it('turns an error response into an ApiError', async () => {
    const response = await apiRequest('/api/readyz', { method: 'GET' }, async () => {
      return new Response(
        JSON.stringify({
          error: {
            code: 'NOT_READY',
            message: 'Database is unreachable',
            requestId: 'req-1',
          },
        }),
        { status: 503, headers: { 'content-type': 'application/json' } },
      );
    }).then(
      () => {
        throw new Error('expected an ApiError');
      },
      (error: unknown) => error,
    );

    expect(response).toBeInstanceOf(ApiError);
    expect(response).toMatchObject({
      code: 'NOT_READY',
      message: 'Database is unreachable',
      requestId: 'req-1',
      status: 503,
    });
  });

  it('keeps the error body so a stale slip can be shown', async () => {
    const body = {
      error: {
        code: 'STALE_VERSION',
        message: 'This slip was saved by someone else. Reload it and try again.',
        requestId: 'req-stale',
      },
      slip: { id: 'slip-1', version: 2, amount: '9.00' },
    };
    const error = await apiRequest('/api/finance/slips/slip-1', { method: 'PATCH' }, async () => {
      return new Response(JSON.stringify(body), {
        status: 409,
        headers: { 'content-type': 'application/json' },
      });
    }).then(
      () => {
        throw new Error('expected an ApiError');
      },
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: 'STALE_VERSION', body });
  });

  it('sends credentials once and does not retry a POST', async () => {
    const calls: RequestInit[] = [];
    await apiRequest('/api/slips', { method: 'POST', body: '{}' }, async (_path, init) => {
      calls.push(init ?? {});
      return new Response(
        JSON.stringify({
          error: { code: 'NOPE', message: 'No', requestId: 'req-2' },
        }),
        { status: 400 },
      );
    }).catch((error: unknown) => error);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.credentials).toBe('include');
    const headers = new Headers(calls[0]?.headers);
    expect(headers.get('Accept')).toBe('application/json');
  });

  it('marks a body-less POST as JSON so logout is not refused', async () => {
    const calls: RequestInit[] = [];
    await apiRequest('/api/auth/logout', { method: 'POST' }, async (_path, init) => {
      calls.push(init ?? {});
      return new Response(null, { status: 204 });
    });

    const headers = new Headers(calls[0]?.headers);
    expect(headers.get('Content-Type')).toBe('application/json');
  });
});

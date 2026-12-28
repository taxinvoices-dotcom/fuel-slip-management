import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';

vi.mock('../src/middleware/authz.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/middleware/authz.ts')>();
  return {
    ...actual,
    // WHY: the role guard always sets the account before the handler. This stand-in
    // leaves it unset so the handler's own sign-in check is the one that answers.
    route: (
      router: express.Router,
      method: 'get' | 'post' | 'patch',
      path: string,
      _policy: unknown,
      _db: unknown,
      handler: express.RequestHandler,
    ) => {
      router[method](path, handler);
    },
  };
});

describe('credit account guard', () => {
  it('refuses a credit write when the request has no signed-in account', async () => {
    const { createCreditRouter } = await import('../src/modules/credit/http.ts');
    const app = express();
    app.use(express.json());
    app.use(createCreditRouter({ db: {} as Pool }));
    app.use(
      (
        error: { httpStatus?: number; code?: string; message?: string },
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        res.status(error.httpStatus ?? 500).json({
          code: error.code ?? 'INTERNAL',
          message: error.message ?? '',
        });
      },
    );
    const created = await request(app)
      .post('/credit')
      .send({ type: 'top_up', amount: '10.00', effectiveFrom: '2026-12-01' });
    expect(created.status).toBe(401);
    expect(created.body.code).toBe('UNAUTHENTICATED');
    expect(created.body.message).toBe('Sign in again.');
    const voided = await request(app)
      .post('/credit/11111111-1111-4111-8111-111111111111/void')
      .send({ reason: 'No account.' });
    expect(voided.status).toBe(401);
  });
});

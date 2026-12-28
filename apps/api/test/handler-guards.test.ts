import express from 'express';
import session from 'express-session';
import type { Pool } from 'pg';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/middleware/authz.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/middleware/authz.ts')>();
  return {
    ...actual,
    // WHY: the role guard always sets the account before the handler. This stand-in
    // leaves it unset so each handler's own sign-in check is the one that answers.
    route: (
      router: express.Router,
      method: 'get' | 'post' | 'patch',
      path: string,
      _policy: unknown,
      dbOrHandler: unknown,
      ...handlers: express.RequestHandler[]
    ) => {
      const routeHandlers =
        typeof dbOrHandler === 'function'
          ? [dbOrHandler as express.RequestHandler, ...handlers]
          : handlers;
      router[method](path, ...routeHandlers);
    },
  };
});

function errorApp(router: express.Router): express.Express {
  const app = express();
  app.use(express.json());
  app.use(router);
  app.use(
    (
      error: { httpStatus?: number; code?: string },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      res.status(error.httpStatus ?? 500).json({ code: error.code ?? 'INTERNAL' });
    },
  );
  return app;
}

describe('handler sign-in guards', () => {
  it('refuses finance, admin, and slip handlers when no account is set', async () => {
    const { createFinanceSlipRouter } = await import('../src/modules/slips/finance-http.ts');
    const { createAdminRouter } = await import('../src/modules/admin/http.ts');
    const { createSlipRouter } = await import('../src/modules/slips/http.ts');
    const storage = {
      putPhoto: async () => undefined,
      getSignedPhotoUrl: async () => 'https://example',
      deletePhoto: async () => undefined,
      listPhotos: async () => [],
    };
    const finance = await request(
      errorApp(createFinanceSlipRouter({ db: {} as Pool, storage })),
    ).get('/slips/11111111-1111-4111-8111-111111111111');
    expect(finance.status).toBe(401);
    const admin = await request(errorApp(createAdminRouter({ db: {} as Pool }))).get('/users');
    expect(admin.status).toBe(403);
    const slips = await request(errorApp(createSlipRouter({ db: {} as Pool, storage }))).get(
      '/mine',
    );
    expect(slips.status).toBe(401);
  });

  it('refuses an authenticator reset when the signed-in role is not admin', async () => {
    const { mountMfaRoutes } = await import('../src/modules/auth/mfa.ts');
    const financeId = '11111111-1111-4111-8111-111111111111';
    const db = {
      query: async () => ({
        rows: [
          {
            id: financeId,
            name: 'Finance',
            email: 'finance.one@example.com',
            role: 'finance',
            password_hash: 'hash',
            is_active: true,
            must_change_password: false,
            totp_enabled: true,
            failed_attempts: 0,
            locked_until: null,
          },
        ],
      }),
    } as unknown as Pool;
    const router = express.Router();
    mountMfaRoutes(router, {
      db,
      totpKey: Buffer.from('BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=', 'base64'),
      now: () => new Date('2026-12-01T00:00:00.000Z'),
    });
    const app = express();
    app.use(express.json());
    app.use(
      session({
        secret: 'test-only-session-secret-change-me-32ch',
        resave: false,
        saveUninitialized: true,
      }),
    );
    app.use((req, _res, next) => {
      req.session.user = { id: financeId, role: 'finance', mfaVerified: true };
      next();
    });
    app.use(router);
    const reset = await request(app).post('/mfa/reset').send({ userId: financeId });
    expect(reset.status).toBe(403);
    expect(reset.body.error.message).toBe('Only an admin can reset an authenticator.');
  });
});

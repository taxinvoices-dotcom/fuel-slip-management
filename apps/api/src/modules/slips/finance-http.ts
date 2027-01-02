import {
  isPlainText,
  optionalNoteSchema,
  slipNumberSchema,
  type FuelType,
  type SlipStatus,
} from '@fsms/shared';
import type { Request, Response, Router } from 'express';
import { Router as createRouter } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { withTransaction } from '../../db/tx.ts';
import { AppError, errorBody } from '../../lib/errors.ts';
import {
  abandonSlipListRefresh,
  beginSlipListRefresh,
  clearSlipListCache,
  readSlipListCache,
  slipListCacheIsFresh,
  writeSlipListCache,
} from '../../lib/slip-list-cache.ts';
import { queryKeysAllowed } from '../../lib/input.ts';
import { route, type ActiveAccount } from '../../middleware/authz.ts';
import { auditFromRequest, requestId } from '../auth/audit-request.ts';
import type { PhotoStorage } from '../storage/s3.ts';
import { isIsoDate } from '../totals/range.ts';
import { sendSlipExport } from './export-slips.ts';
import { parseSlipAmount, parseSlipLitres } from './fields.ts';
import {
  correctSlip,
  decodeFinanceCursor,
  readFilteredTotal,
  readFinanceSlip,
  readSlipHistory,
  reviewSlip,
  searchSlips,
  slipAuditView,
  StaleVersionError,
  voidSlip,
  writeSlipAudit,
  type FinanceSlip,
  type SlipFilters,
  type SlipPatch,
} from './finance.ts';

const optionalText = z.string().min(1).max(2_000).optional();

const searchSchema = z
  .object({
    from: optionalText,
    to: optionalText,
    driverId: optionalText,
    vehicleId: optionalText,
    fuelType: optionalText,
    status: optionalText,
    amountExact: optionalText,
    amountMin: optionalText,
    amountMax: optionalText,
    slipNumber: optionalText,
    includeVoided: optionalText,
    includeFilteredTotal: optionalText,
    cursor: optionalText,
  })
  .strict();

const statusSchema = z
  .object({
    status: z.enum(['verified', 'queried']),
    note: optionalNoteSchema,
    expectedVersion: z.number().int().positive(),
  })
  .strict();

const patchSchema = z
  .object({
    amount: z.string().optional(),
    fuelType: z.enum(['petrol', 'diesel']).optional(),
    vehicleId: z.string().uuid().nullable().optional(),
    litres: z.string().nullable().optional(),
    slipNumber: z.union([slipNumberSchema, z.null()]).optional(),
    slipAt: z.string().optional(),
    reason: z.string().trim().min(5).max(300),
    expectedVersion: z.number().int().positive(),
  })
  .strict();

const voidSchema = z
  .object({
    reason: z.string().trim().min(5).max(300),
    expectedVersion: z.number().int().positive(),
  })
  .strict();

const PHOTO_URL_SECONDS = 60;

function accountFrom(res: Response): ActiveAccount {
  const account = res.locals.authUser as ActiveAccount | undefined;
  if (!account) {
    throw new AppError('UNAUTHENTICATED', 401, 'Sign in again.');
  }
  return account;
}

function sendError(res: Response, error: AppError): void {
  res.status(error.httpStatus).json(errorBody(error.code, error.message, requestId(res)));
}

/**
 * WHY: a cached slip page is already JSON text. Sending that text skips building the same
 * body again for every finance poll. The content type stays the one res.json would set.
 */
function sendSlipPage(res: Response, payload: string): void {
  res.status(200).type('application/json').send(payload);
}

function sendStale(res: Response, slip: FinanceSlip): void {
  res.status(409).json({
    error: errorBody(
      'STALE_VERSION',
      'This slip was saved by someone else. Reload it and try again.',
      requestId(res),
    ).error,
    slip,
  });
}

function isFuel(value: string): value is FuelType {
  return value === 'petrol' || value === 'diesel';
}

function isStatus(value: string): value is SlipStatus {
  return value === 'submitted' || value === 'verified' || value === 'queried';
}

function isTimestamp(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.test(value) &&
    !Number.isNaN(Date.parse(value))
  );
}

function readFilters(query: unknown): {
  filters: SlipFilters;
  cursor: string | undefined;
  includeFilteredTotal: boolean;
} {
  const parsed = searchSchema.safeParse(query);
  if (!parsed.success) {
    throw new AppError('VALIDATION', 400, 'The slip search is not valid.');
  }
  const value = parsed.data;
  if (
    (value.from !== undefined && !isIsoDate(value.from)) ||
    (value.to !== undefined && !isIsoDate(value.to))
  ) {
    throw new AppError('VALIDATION', 400, 'The slip search is not valid.');
  }
  if (value.from !== undefined && value.to !== undefined && value.from > value.to) {
    throw new AppError('VALIDATION', 400, 'The end date is before the start date.');
  }
  if (
    value.amountExact !== undefined &&
    (value.amountMin !== undefined || value.amountMax !== undefined)
  ) {
    throw new AppError('VALIDATION', 400, 'Use an exact amount or a range, not both.');
  }
  const uuid = z.string().uuid();
  if (
    (value.driverId !== undefined && !uuid.safeParse(value.driverId).success) ||
    (value.vehicleId !== undefined && !uuid.safeParse(value.vehicleId).success)
  ) {
    throw new AppError('VALIDATION', 400, 'The slip search is not valid.');
  }
  if (value.fuelType !== undefined && !isFuel(value.fuelType)) {
    throw new AppError('VALIDATION', 400, 'Choose petrol or diesel.');
  }
  if (value.status !== undefined && !isStatus(value.status)) {
    throw new AppError('VALIDATION', 400, 'The slip search is not valid.');
  }
  if (
    value.includeVoided !== undefined &&
    value.includeVoided !== 'true' &&
    value.includeVoided !== 'false'
  ) {
    throw new AppError('VALIDATION', 400, 'The slip search is not valid.');
  }
  if (value.includeFilteredTotal !== undefined && value.includeFilteredTotal !== 'true') {
    throw new AppError('VALIDATION', 400, 'The slip search is not valid.');
  }
  if (
    value.slipNumber !== undefined &&
    (value.slipNumber.length > 40 || !isPlainText(value.slipNumber))
  ) {
    throw new AppError('VALIDATION', 400, 'The slip number must be 40 characters or fewer.');
  }
  return {
    filters: {
      from: value.from,
      to: value.to,
      driverId: value.driverId,
      vehicleId: value.vehicleId,
      fuelType: value.fuelType !== undefined && isFuel(value.fuelType) ? value.fuelType : undefined,
      status: value.status !== undefined && isStatus(value.status) ? value.status : undefined,
      amountExact: value.amountExact === undefined ? undefined : parseSlipAmount(value.amountExact),
      amountMin: value.amountMin === undefined ? undefined : parseSlipAmount(value.amountMin),
      amountMax: value.amountMax === undefined ? undefined : parseSlipAmount(value.amountMax),
      slipNumber: value.slipNumber,
      includeVoided: value.includeVoided === 'true',
    },
    cursor: value.cursor,
    includeFilteredTotal: value.includeFilteredTotal === 'true',
  };
}

function readPatch(body: unknown): { patch: SlipPatch; reason: string; expectedVersion: number } {
  const parsed = patchSchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError(
      'VALIDATION',
      400,
      'Give a reason of 5 to 300 characters and the slip version.',
    );
  }
  const value = parsed.data;
  const patch: SlipPatch = {};
  if (value.amount !== undefined) {
    patch.amount = parseSlipAmount(value.amount);
  }
  if (value.fuelType !== undefined) {
    patch.fuelType = value.fuelType;
  }
  if (value.vehicleId !== undefined) {
    patch.vehicleId = value.vehicleId;
  }
  if (value.litres !== undefined) {
    patch.litres = value.litres === null ? null : parseSlipLitres(value.litres);
  }
  if (value.slipNumber !== undefined) {
    patch.slipNumber = value.slipNumber;
  }
  if (value.slipAt !== undefined) {
    if (!isTimestamp(value.slipAt)) {
      throw new AppError('VALIDATION', 400, 'The slip time is not valid.');
    }
    patch.slipAt = value.slipAt;
  }
  if (Object.keys(patch).length === 0) {
    throw new AppError('VALIDATION', 400, 'Choose a field to correct.');
  }
  return { patch, reason: value.reason, expectedVersion: value.expectedVersion };
}

function slipId(req: Request): string {
  const raw = req.params.id;
  const parsed = z
    .string()
    .uuid()
    .safeParse(typeof raw === 'string' ? raw : undefined);
  if (!parsed.success) {
    throw new AppError('NOT_FOUND', 404, 'That slip was not found.');
  }
  return parsed.data;
}

/**
 * WHY: finance and admin review slips here. A driver already has /api/slips for their own rows.
 * These routes add the company view, the correction, and the export. The photo URL is not on the
 * list. Opening the photo is its own request, and that request is audited before the URL exists.
 */
export function createFinanceSlipRouter(deps: {
  db: Pool;
  storage: PhotoStorage;
  cacheReads?: boolean;
}): Router {
  const router = createRouter();
  const db = deps.db;
  const cacheReads = deps.cacheReads === true;
  const staff = { roles: ['finance', 'admin'] } as const;

  route(router, 'get', '/export', staff, db, (req: Request, res: Response, next) => {
    const account = accountFrom(res);
    const format = req.query.format;
    if (format !== 'csv' && format !== 'xlsx' && format !== 'pdf') {
      sendError(res, new AppError('VALIDATION', 400, 'Choose a csv, xlsx, or pdf export.'));
      return;
    }
    let filters: SlipFilters;
    try {
      const query = { ...req.query };
      delete query.format;
      filters = readFilters(query).filters;
    } catch (error) {
      if (error instanceof AppError) {
        sendError(res, error);
        return;
      }
      next(error);
      return;
    }
    sendSlipExport(db, res, format, filters, account, auditFromRequest(req, res)).catch(
      (error: unknown) => {
        if (res.headersSent) {
          res.end();
          return;
        }
        if (error instanceof AppError) {
          sendError(res, error);
          return;
        }
        next(error);
      },
    );
  });

  route(router, 'get', '/slips', staff, db, (req: Request, res: Response, next) => {
    let parsed: ReturnType<typeof readFilters>;
    try {
      parsed = readFilters(req.query);
    } catch (error) {
      if (error instanceof AppError) {
        sendError(res, error);
        return;
      }
      next(error);
      return;
    }
    let cursor: { at: string; id: string } | null = null;
    try {
      cursor = parsed.cursor === undefined ? null : decodeFinanceCursor(parsed.cursor);
    } catch (error) {
      if (error instanceof AppError) {
        sendError(res, error);
        return;
      }
      next(error);
      return;
    }
    const cacheKey = cacheReads ? `slips:${req.originalUrl}` : undefined;
    const loadPage = (): Promise<{
      slips: FinanceSlip[];
      nextCursor: string | null;
      filteredTotal?: { amount: string; count: number };
    }> => {
      const page = searchSlips(db, parsed.filters, cursor);
      const total = parsed.includeFilteredTotal
        ? readFilteredTotal(db, parsed.filters)
        : Promise.resolve(undefined);
      return Promise.all([page, total]).then(([found, filteredTotal]) => ({
        slips: found.slips,
        nextCursor: found.nextCursor,
        ...(filteredTotal === undefined ? {} : { filteredTotal }),
      }));
    };
    if (cacheKey !== undefined) {
      const cached = readSlipListCache(cacheKey);
      if (typeof cached === 'string' && slipListCacheIsFresh(cacheKey)) {
        sendSlipPage(res, cached);
        return;
      }
      if (typeof cached === 'string') {
        if (beginSlipListRefresh(cacheKey)) {
          void loadPage()
            .then((body) => {
              writeSlipListCache(cacheKey, JSON.stringify(body));
            })
            .catch(() => {
              abandonSlipListRefresh(cacheKey);
            });
        }
        sendSlipPage(res, cached);
        return;
      }
    }
    loadPage()
      .then((body) => {
        const payload = JSON.stringify(body);
        if (cacheKey !== undefined) {
          writeSlipListCache(cacheKey, payload);
        }
        sendSlipPage(res, payload);
      })
      .catch(next);
  });

  route(router, 'get', '/slips/:id/photo-url', staff, db, (req: Request, res: Response, next) => {
    if (!queryKeysAllowed(req.query, [])) {
      sendError(res, new AppError('VALIDATION', 400, 'The query is not valid.'));
      return;
    }
    const account = accountFrom(res);
    let id: string;
    try {
      id = slipId(req);
    } catch (error) {
      if (error instanceof AppError) {
        sendError(res, error);
        return;
      }
      next(error);
      return;
    }
    const trail = auditFromRequest(req, res);
    readFinanceSlip(db, id)
      .then(async (slip) => {
        if (!slip) {
          sendError(res, new AppError('NOT_FOUND', 404, 'That slip was not found.'));
          return;
        }
        await withTransaction(db, (client) =>
          writeSlipAudit(client, {
            actorId: account.id,
            actorRole: account.role,
            action: 'photo_viewed',
            entityId: slip.id,
            before: null,
            after: { id: slip.id },
            reason: null,
            ip: trail.ip,
            userAgent: trail.userAgent,
            requestId: trail.requestId,
          }),
        );
        const url = await deps.storage.getSignedPhotoUrl(slip.photoKey, PHOTO_URL_SECONDS);
        res.status(200).json({ url, expiresInSeconds: PHOTO_URL_SECONDS });
      })
      .catch(next);
  });

  route(router, 'get', '/slips/:id/history', staff, db, (req: Request, res: Response, next) => {
    if (!queryKeysAllowed(req.query, [])) {
      sendError(res, new AppError('VALIDATION', 400, 'The query is not valid.'));
      return;
    }
    let id: string;
    try {
      id = slipId(req);
    } catch (error) {
      if (error instanceof AppError) {
        sendError(res, error);
        return;
      }
      next(error);
      return;
    }
    readFinanceSlip(db, id)
      .then(async (slip) => {
        if (!slip) {
          sendError(res, new AppError('NOT_FOUND', 404, 'That slip was not found.'));
          return;
        }
        const events = await readSlipHistory(db, id);
        res.status(200).json({ events });
      })
      .catch(next);
  });

  route(router, 'get', '/slips/:id', staff, db, (req: Request, res: Response, next) => {
    if (!queryKeysAllowed(req.query, [])) {
      sendError(res, new AppError('VALIDATION', 400, 'The query is not valid.'));
      return;
    }
    const account = accountFrom(res);
    let id: string;
    try {
      id = slipId(req);
    } catch (error) {
      if (error instanceof AppError) {
        sendError(res, error);
        return;
      }
      next(error);
      return;
    }
    const trail = auditFromRequest(req, res);
    readFinanceSlip(db, id)
      .then(async (slip) => {
        if (!slip) {
          sendError(res, new AppError('NOT_FOUND', 404, 'That slip was not found.'));
          return;
        }
        const { photoKey: _photoKey, ...publicSlip } = slip;
        await withTransaction(db, (client) =>
          writeSlipAudit(client, {
            actorId: account.id,
            actorRole: account.role,
            action: 'slip_viewed',
            entityId: slip.id,
            before: null,
            after: slipAuditView(publicSlip),
            reason: null,
            ip: trail.ip,
            userAgent: trail.userAgent,
            requestId: trail.requestId,
          }),
        );
        res.status(200).json(publicSlip);
      })
      .catch(next);
  });

  route(router, 'post', '/slips/:id/status', staff, db, (req: Request, res: Response, next) => {
    const account = accountFrom(res);
    const parsed = statusSchema.safeParse(req.body);
    let id: string;
    try {
      id = slipId(req);
    } catch (error) {
      if (error instanceof AppError) {
        sendError(res, error);
        return;
      }
      next(error);
      return;
    }
    if (!parsed.success) {
      sendError(
        res,
        new AppError('VALIDATION', 400, 'Choose verified or queried, and send the slip version.'),
      );
      return;
    }
    const trail = auditFromRequest(req, res);
    const note =
      parsed.data.note === undefined || parsed.data.note.length === 0 ? null : parsed.data.note;
    withTransaction(db, async (client) => {
      const result = await reviewSlip(
        client,
        id,
        parsed.data.expectedVersion,
        parsed.data.status,
        note,
        account.id,
      );
      await writeSlipAudit(client, {
        actorId: account.id,
        actorRole: account.role,
        action: 'slip_status_changed',
        entityId: id,
        before: slipAuditView(result.before),
        after: slipAuditView(result.after),
        reason: note,
        ip: trail.ip,
        userAgent: trail.userAgent,
        requestId: trail.requestId,
      });
      return result.after;
    })
      .then((slip) => {
        clearSlipListCache();
        res.status(200).json(slip);
      })
      .catch((error: unknown) => sendChangeError(res, next, error));
  });

  route(router, 'patch', '/slips/:id', staff, db, (req: Request, res: Response, next) => {
    const account = accountFrom(res);
    let id: string;
    let change: ReturnType<typeof readPatch>;
    try {
      id = slipId(req);
      change = readPatch(req.body);
    } catch (error) {
      if (error instanceof AppError) {
        sendError(res, error);
        return;
      }
      next(error);
      return;
    }
    const trail = auditFromRequest(req, res);
    withTransaction(db, async (client) => {
      const result = await correctSlip(client, id, change.expectedVersion, change.patch);
      await writeSlipAudit(client, {
        actorId: account.id,
        actorRole: account.role,
        action: 'slip_corrected',
        entityId: id,
        before: slipAuditView(result.before),
        after: slipAuditView(result.after),
        reason: change.reason,
        ip: trail.ip,
        userAgent: trail.userAgent,
        requestId: trail.requestId,
      });
      return result.after;
    })
      .then((slip) => {
        clearSlipListCache();
        res.status(200).json(slip);
      })
      .catch((error: unknown) => sendChangeError(res, next, error));
  });

  route(router, 'post', '/slips/:id/void', staff, db, (req: Request, res: Response, next) => {
    const account = accountFrom(res);
    const parsed = voidSchema.safeParse(req.body);
    let id: string;
    try {
      id = slipId(req);
    } catch (error) {
      if (error instanceof AppError) {
        sendError(res, error);
        return;
      }
      next(error);
      return;
    }
    if (!parsed.success) {
      sendError(
        res,
        new AppError(
          'VALIDATION',
          400,
          'Give a reason of 5 to 300 characters and the slip version.',
        ),
      );
      return;
    }
    const trail = auditFromRequest(req, res);
    withTransaction(db, async (client) => {
      const result = await voidSlip(client, id, parsed.data.expectedVersion);
      await writeSlipAudit(client, {
        actorId: account.id,
        actorRole: account.role,
        action: 'slip_voided',
        entityId: id,
        before: slipAuditView(result.before),
        after: slipAuditView(result.after),
        reason: parsed.data.reason,
        ip: trail.ip,
        userAgent: trail.userAgent,
        requestId: trail.requestId,
      });
      return result.after;
    })
      .then((slip) => {
        clearSlipListCache();
        res.status(200).json(slip);
      })
      .catch((error: unknown) => sendChangeError(res, next, error));
  });

  return router;
}

function sendChangeError(res: Response, next: (error?: unknown) => void, error: unknown): void {
  if (error instanceof StaleVersionError) {
    sendStale(res, error.slip);
    return;
  }
  if (error instanceof AppError) {
    sendError(res, error);
    return;
  }
  next(error);
}

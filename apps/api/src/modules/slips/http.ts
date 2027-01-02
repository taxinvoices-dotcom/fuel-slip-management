import type { Request, RequestHandler, Response, Router } from 'express';
import { Router as createRouter } from 'express';
import multer from 'multer';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { withTransaction } from '../../db/tx.ts';
import { AppError, errorBody } from '../../lib/errors.ts';
import { clearSlipListCache } from '../../lib/slip-list-cache.ts';
import { queryKeysAllowed } from '../../lib/input.ts';
import { route, type ActiveAccount } from '../../middleware/authz.ts';
import { auditFromRequest, requestId } from '../auth/audit-request.ts';
import { auditRequestFromTrail, record } from '../audit/record.ts';
import type { PhotoStorage } from '../storage/s3.ts';
import {
  findOwnedPhotoKey,
  findSlipForRead,
  listOwnSlips,
  toDriverSlip,
  toPublicSlip,
  type SlipCursor,
  type StoredSlip,
} from './queries.ts';
import { submitSlip } from './submit.ts';

const PHOTO_URL_SECONDS = 60;

const PHOTO_LIMIT_BYTES = 3 * 1024 * 1024;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: PHOTO_LIMIT_BYTES, files: 1 },
});

type MemoryFile = { buffer?: Buffer };

/**
 * WHY: the upload stays in memory and is capped at 3 MB, with a single file field.
 * Writing it to disk would leave a slip photo on the API machine. A larger file or a
 * second attachment is rejected before processPhoto runs.
 */
function readPhoto(req: Request, res: Response, next: (error?: unknown) => void): void {
  upload.single('photo')(req, res, (error?: unknown) => {
    if (!error) {
      next();
      return;
    }
    if (isFileTooLarge(error)) {
      next(new AppError('PAYLOAD_TOO_LARGE', 413, 'The photo is larger than 3 MB.'));
      return;
    }
    next(new AppError('VALIDATION', 400, 'Send one photo of the slip.'));
  });
}

function isFileTooLarge(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'LIMIT_FILE_SIZE'
  );
}

function photoBuffer(req: Request): Buffer | undefined {
  const file = (req as Request & { file?: MemoryFile }).file;
  if (!file?.buffer || file.buffer.length === 0) {
    return undefined;
  }
  return file.buffer;
}

function accountFrom(res: Response): ActiveAccount {
  const account = res.locals.authUser as ActiveAccount | undefined;
  if (!account) {
    throw new AppError('UNAUTHENTICATED', 401, 'Sign in again.');
  }
  return account;
}

function sendDuplicate(res: Response, slip: StoredSlip): void {
  const request = requestId(res);
  res.status(409).json({
    error: {
      code: 'LIKELY_DUPLICATE',
      message: 'Is this a new slip?',
      requestId: request,
      id: slip.id,
      uploadedAt: slip.uploadedAt.toISOString(),
      amount: slip.amount,
    },
  });
}

/**
 * WHY: a cursor that is not ours must not be turned into a database error. The token is
 * the previous page's timestamp and id, and a bad token is a 400 rather than an empty page
 * that looks like the driver has no slips.
 */
export function decodeSlipCursor(token: string): SlipCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  } catch {
    throw new AppError('VALIDATION', 400, 'The page cursor is not valid.');
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new AppError('VALIDATION', 400, 'The page cursor is not valid.');
  }
  const at = (parsed as { at?: unknown }).at;
  const id = z
    .string()
    .uuid()
    .safeParse((parsed as { id?: unknown }).id);
  if (typeof at !== 'string' || at.length === 0 || at.length > 80 || !id.success) {
    throw new AppError('VALIDATION', 400, 'The page cursor is not valid.');
  }
  return { at, id: id.data };
}

function encodeSlipCursor(cursor: SlipCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function notFound(res: Response): void {
  res.status(404).json(errorBody('NOT_FOUND', 'That slip was not found.', requestId(res)));
}

/**
 * WHY: POST is drivers only. The list is that same driver, taken from the session. Reading
 * one slip is the owner or finance or admin. A driver who asks for someone else's id gets
 * 404, the same answer as a missing id, so the status does not reveal that the slip exists.
 */
export function createSlipRouter(deps: {
  db: Pool;
  storage: PhotoStorage;
  onInserted?: (client: PoolClient) => Promise<void>;
}): Router {
  const router = createRouter();
  const { db, storage } = deps;

  route(
    router,
    'post',
    '/',
    { roles: ['driver'] },
    db,
    readPhoto as RequestHandler,
    (req, res, next) => {
      const driver = accountFrom(res);
      submitSlip(db, storage, {
        driverId: driver.id,
        body: req.body,
        photo: photoBuffer(req),
        trail: auditFromRequest(req, res),
        onInserted: deps.onInserted,
      })
        .then((result) => {
          if (result.kind === 'duplicate') {
            sendDuplicate(res, result.slip);
            return;
          }
          const status = result.kind === 'created' ? 201 : 200;
          if (result.kind === 'created') {
            clearSlipListCache();
          }
          res.status(status).json(toPublicSlip(result.slip));
        })
        .catch(next);
    },
  );

  route(router, 'get', '/mine', { roles: ['driver'] }, db, (req, res, next) => {
    // WHY: the list is always the session account. A driver id in the query is an unknown
    // field and is refused, so one driver cannot even ask for another person's slips.
    if (!queryKeysAllowed(req.query, ['cursor'])) {
      next(new AppError('VALIDATION', 400, 'The page cursor is not valid.'));
      return;
    }
    const driver = accountFrom(res);
    const rawCursor = req.query.cursor;
    let cursor: SlipCursor | null = null;
    if (Array.isArray(rawCursor)) {
      next(new AppError('VALIDATION', 400, 'The page cursor is not valid.'));
      return;
    }
    if (typeof rawCursor === 'string' && rawCursor.length > 0) {
      try {
        cursor = decodeSlipCursor(rawCursor);
      } catch (error) {
        next(error);
        return;
      }
    }
    listOwnSlips(db, driver.id, cursor)
      .then((page) => {
        res.status(200).json({
          slips: page.slips,
          nextCursor: page.hasMore && page.last ? encodeSlipCursor(page.last) : null,
        });
      })
      .catch(next);
  });

  /**
   * WHY: the owner gets the same 60 second signed link and the same photo_viewed audit
   * row as finance. The audit is written before the URL is signed, so a view is recorded
   * even if signing then fails. Another driver's id is 404, the same as a missing slip.
   */
  route(router, 'get', '/:id/photo-url', { roles: ['driver'] }, db, (req, res, next) => {
    if (!queryKeysAllowed(req.query, [])) {
      next(new AppError('VALIDATION', 400, 'The query is not valid.'));
      return;
    }
    const driver = accountFrom(res);
    const rawId = req.params.id;
    const parsed = z
      .string()
      .uuid()
      .safeParse(typeof rawId === 'string' ? rawId : undefined);
    if (!parsed.success) {
      notFound(res);
      return;
    }
    const trail = auditFromRequest(req, res);
    findOwnedPhotoKey(db, parsed.data, driver.id)
      .then(async (photoKey) => {
        if (photoKey === undefined) {
          notFound(res);
          return;
        }
        await withTransaction(db, (client) =>
          record(client, {
            actor: { id: driver.id, role: driver.role },
            action: 'photo_viewed',
            entityType: 'fuel_slip',
            entityId: parsed.data,
            after: { id: parsed.data },
            req: auditRequestFromTrail(trail),
          }),
        );
        const url = await storage.getSignedPhotoUrl(photoKey, PHOTO_URL_SECONDS);
        res.status(200).json({ url, expiresInSeconds: PHOTO_URL_SECONDS });
      })
      .catch(next);
  });

  route(router, 'get', '/:id', 'authenticated', db, (req, res, next) => {
    if (!queryKeysAllowed(req.query, [])) {
      next(new AppError('VALIDATION', 400, 'The query is not valid.'));
      return;
    }
    const account = accountFrom(res);
    const rawId = req.params.id;
    const parsed = z
      .string()
      .uuid()
      .safeParse(typeof rawId === 'string' ? rawId : undefined);
    if (!parsed.success) {
      notFound(res);
      return;
    }
    findSlipForRead(db, parsed.data)
      .then((slip) => {
        if (!slip) {
          notFound(res);
          return;
        }
        const staff = account.role === 'finance' || account.role === 'admin';
        if (!staff && slip.driverId !== account.id) {
          notFound(res);
          return;
        }
        res.status(200).json(toDriverSlip(slip));
      })
      .catch(next);
  });

  return router;
}

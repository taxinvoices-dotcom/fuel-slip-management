import type { Request, Response, Router } from 'express';
import { Router as createRouter } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { AppError, errorBody } from '../../lib/errors.ts';
import { queryKeysAllowed } from '../../lib/input.ts';
import { route } from '../../middleware/authz.ts';
import { requestId } from '../auth/audit-request.ts';
import { AUDIT_ACTIONS } from './actions.ts';
import { decodeAuditCursor, listAudit, readAuditEvent, type AuditListFilters } from './list.ts';

const optionalText = z.string().min(1).max(2_000).optional();

const querySchema = z
  .object({
    actor: optionalText,
    action: optionalText,
    entity: optionalText,
    from: optionalText,
    to: optionalText,
    cursor: optionalText,
  })
  .strict();

function isTimestamp(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.test(value) &&
    !Number.isNaN(Date.parse(value))
  );
}

function readFilters(query: unknown): { filters: AuditListFilters; cursor: string | undefined } {
  const parsed = querySchema.safeParse(query);
  if (!parsed.success) {
    throw new AppError('VALIDATION', 400, 'The audit query is not valid.');
  }
  const value = parsed.data;
  if (value.actor !== undefined && !z.string().uuid().safeParse(value.actor).success) {
    throw new AppError('VALIDATION', 400, 'The audit query is not valid.');
  }
  if (value.action !== undefined && !(AUDIT_ACTIONS as readonly string[]).includes(value.action)) {
    throw new AppError('VALIDATION', 400, 'The audit query is not valid.');
  }
  if (
    (value.from !== undefined && !isTimestamp(value.from)) ||
    (value.to !== undefined && !isTimestamp(value.to))
  ) {
    throw new AppError('VALIDATION', 400, 'The audit query is not valid.');
  }
  if (
    value.from !== undefined &&
    value.to !== undefined &&
    Date.parse(value.from) > Date.parse(value.to)
  ) {
    throw new AppError('VALIDATION', 400, 'The end time is before the start time.');
  }
  return {
    filters: {
      actor: value.actor,
      action: value.action as AuditListFilters['action'],
      entity: value.entity,
      from: value.from,
      to: value.to,
    },
    cursor: value.cursor,
  };
}

/**
 * WHY: only an admin may read the company history. Finance already sees a slip's own correction.
 * The route sits behind the authenticator check with the rest of /api/admin, so a staff session
 * that has not entered a code is stopped before this handler.
 */
export function createAuditRouter(deps: { db: Pool }): Router {
  const router = createRouter();
  const db = deps.db;

  route(router, 'get', '/audit', { roles: ['admin'] }, db, (req: Request, res: Response, next) => {
    let parsed: ReturnType<typeof readFilters>;
    try {
      parsed = readFilters(req.query);
    } catch (error) {
      if (error instanceof AppError) {
        res.status(error.httpStatus).json(errorBody(error.code, error.message, requestId(res)));
        return;
      }
      next(error);
      return;
    }
    const cursor = parsed.cursor === undefined ? null : decodeAuditCursor(parsed.cursor);
    if (parsed.cursor !== undefined && cursor === null) {
      res
        .status(400)
        .json(errorBody('VALIDATION', 'The page cursor is not valid.', requestId(res)));
      return;
    }
    listAudit(db, parsed.filters, cursor)
      .then((page) => {
        res.status(200).json(page);
      })
      .catch(next);
  });

  route(
    router,
    'get',
    '/audit/:id',
    { roles: ['admin'] },
    db,
    (req: Request, res: Response, next) => {
      if (!queryKeysAllowed(req.query, [])) {
        res.status(400).json(errorBody('VALIDATION', 'The query is not valid.', requestId(res)));
        return;
      }
      const id = typeof req.params.id === 'string' ? req.params.id : '';
      if (!/^\d+$/.test(id)) {
        res
          .status(400)
          .json(errorBody('VALIDATION', 'The audit event id is not valid.', requestId(res)));
        return;
      }
      readAuditEvent(db, id)
        .then((event) => {
          if (!event) {
            res
              .status(404)
              .json(errorBody('NOT_FOUND', 'That audit event was not found.', requestId(res)));
            return;
          }
          res.status(200).json({ event });
        })
        .catch(next);
    },
  );

  return router;
}

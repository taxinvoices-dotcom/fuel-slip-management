import { personNameSchema, type UserRole } from '@fsms/shared';
import type { Request, Response, Router } from 'express';
import { Router as createRouter } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { errorBody } from '../../lib/errors.ts';
import { jsonBodyIsEmpty } from '../../lib/input.ts';
import { route, type ActiveAccount } from '../../middleware/authz.ts';
import { auditFromRequest, requestId } from '../auth/audit-request.ts';
import {
  createManagedUser,
  listUsers,
  resetManagedMfa,
  resetManagedPassword,
  setUserActive,
  updateManagedUser,
  type Conflict,
} from './users.ts';
import {
  createVehicle,
  deactivateVehicle,
  listActiveVehicles,
  listVehicles,
  updateVehicle,
  type VehicleConflict,
} from './vehicles.ts';
import { decodeRegistrationCursor, encodeRegistrationCursor } from './rules.ts';

const roleSchema = z.enum(['driver', 'finance', 'admin']);

const createUserSchema = z
  .object({
    name: personNameSchema,
    email: z.string().trim().email().max(200),
    phone: z.string().trim().min(1).max(30).nullable().optional(),
    role: roleSchema,
  })
  .strict();

const patchUserSchema = z
  .object({
    name: personNameSchema.optional(),
    phone: z.string().trim().min(1).max(30).nullable().optional(),
    role: roleSchema.optional(),
  })
  .strict()
  .refine(
    (value) => value.name !== undefined || value.phone !== undefined || value.role !== undefined,
  );

const createVehicleSchema = z
  .object({
    registration: z.string().trim().min(1).max(40),
    description: z.string().trim().max(200).nullable().optional(),
  })
  .strict();

const patchVehicleSchema = z
  .object({
    registration: z.string().trim().min(1).max(40).optional(),
    description: z.string().trim().max(200).nullable().optional(),
  })
  .strict()
  .refine((value) => value.registration !== undefined || value.description !== undefined);

const listQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(50).optional(),
    cursor: z.string().uuid().optional(),
    q: z.string().trim().min(1).max(100).optional(),
  })
  .strict();

const activeQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(50).optional(),
    cursor: z.string().min(1).max(80).optional(),
  })
  .strict();

type Actor = { id: string; role: UserRole };

function sendError(res: Response, status: number, code: string, message: string): void {
  res.status(status).json(errorBody(code, message, requestId(res)));
}

function actorFrom(res: Response): Actor | undefined {
  const account = res.locals.authUser as ActiveAccount | undefined;
  if (!account || account.role !== 'admin') {
    return undefined;
  }
  return { id: account.id, role: account.role };
}

function userIdFrom(req: Request): string | undefined {
  const parsed = z.string().uuid().safeParse(req.params.id);
  return parsed.success ? parsed.data : undefined;
}

function readQuery(query: Request['query']): Record<string, string> | undefined {
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(query)) {
    if (typeof value !== 'string') {
      return undefined;
    }
    values[key] = value;
  }
  return values;
}

function sendConflict(res: Response, conflict: Conflict | VehicleConflict): void {
  sendError(res, conflict.status, conflict.code, conflict.message);
}

function blankToNull(value: string | null | undefined): string | null | undefined {
  if (value === undefined || value === null) {
    return value;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/**
 * WHY: admin changes sit behind the role check and behind the authenticator middleware
 * mounted in front of this router. A route added with router.post would not declare that,
 * and the policy walk would fail the build.
 */
export function createAdminRouter(deps: { db: Pool }): Router {
  const { db } = deps;
  const router = createRouter();

  route(router, 'get', '/users', { roles: ['admin'] }, db, (req, res, next) => {
    const actor = actorFrom(res);
    if (!actor) {
      sendError(res, 403, 'FORBIDDEN', 'You cannot do that.');
      return;
    }
    const query = readQuery(req.query);
    const parsed = query ? listQuerySchema.safeParse(query) : undefined;
    if (!parsed?.success) {
      sendError(res, 400, 'VALIDATION', 'The list query is not valid.');
      return;
    }
    listUsers(db, {
      limit: parsed.data.limit ?? 50,
      cursorId: parsed.data.cursor ?? null,
      search: parsed.data.q ?? null,
    })
      .then((page) => {
        res.status(200).json(page);
      })
      .catch(next);
  });

  route(router, 'post', '/users', { roles: ['admin'] }, db, (req, res, next) => {
    const actor = actorFrom(res);
    if (!actor) {
      sendError(res, 403, 'FORBIDDEN', 'You cannot do that.');
      return;
    }
    const parsed = createUserSchema.safeParse(req.body);
    if (!parsed.success) {
      sendError(res, 400, 'VALIDATION', 'The user is not valid.');
      return;
    }
    createManagedUser(
      db,
      actor,
      {
        name: parsed.data.name,
        email: parsed.data.email,
        phone: blankToNull(parsed.data.phone) ?? null,
        role: parsed.data.role,
      },
      auditFromRequest(req, res),
    )
      .then((result) => {
        if ('status' in result) {
          sendConflict(res, result);
          return;
        }
        res.status(201).json(result);
      })
      .catch(next);
  });

  route(router, 'patch', '/users/:id', { roles: ['admin'] }, db, (req, res, next) => {
    const actor = actorFrom(res);
    const userId = userIdFrom(req);
    if (!actor) {
      sendError(res, 403, 'FORBIDDEN', 'You cannot do that.');
      return;
    }
    if (!userId) {
      sendError(res, 400, 'VALIDATION', 'User id is not valid.');
      return;
    }
    const parsed = patchUserSchema.safeParse(req.body);
    if (!parsed.success) {
      sendError(res, 400, 'VALIDATION', 'The user is not valid.');
      return;
    }
    updateManagedUser(
      db,
      actor,
      userId,
      {
        name: parsed.data.name,
        phone: blankToNull(parsed.data.phone),
        role: parsed.data.role,
      },
      auditFromRequest(req, res),
    )
      .then((result) => {
        if (result === 'NOT_FOUND') {
          sendError(res, 404, 'NOT_FOUND', 'User was not found.');
          return;
        }
        if ('status' in result) {
          sendConflict(res, result);
          return;
        }
        res.status(200).json({ user: result });
      })
      .catch(next);
  });

  route(router, 'post', '/users/:id/disable', { roles: ['admin'] }, db, (req, res, next) => {
    setActive(db, req, res, false).catch(next);
  });

  route(router, 'post', '/users/:id/enable', { roles: ['admin'] }, db, (req, res, next) => {
    setActive(db, req, res, true).catch(next);
  });

  route(router, 'post', '/users/:id/reset-password', { roles: ['admin'] }, db, (req, res, next) => {
    if (!jsonBodyIsEmpty(req.body)) {
      sendError(res, 400, 'VALIDATION', 'The request is not valid.');
      return;
    }
    const actor = actorFrom(res);
    const userId = userIdFrom(req);
    if (!actor) {
      sendError(res, 403, 'FORBIDDEN', 'You cannot do that.');
      return;
    }
    if (!userId) {
      sendError(res, 400, 'VALIDATION', 'User id is not valid.');
      return;
    }
    resetManagedPassword(db, actor, userId, auditFromRequest(req, res))
      .then((result) => {
        if (result === 'NOT_FOUND') {
          sendError(res, 404, 'NOT_FOUND', 'User was not found.');
          return;
        }
        res.status(200).json(result);
      })
      .catch(next);
  });

  route(router, 'post', '/users/:id/reset-mfa', { roles: ['admin'] }, db, (req, res, next) => {
    if (!jsonBodyIsEmpty(req.body)) {
      sendError(res, 400, 'VALIDATION', 'The request is not valid.');
      return;
    }
    const actor = actorFrom(res);
    const userId = userIdFrom(req);
    if (!actor) {
      sendError(res, 403, 'FORBIDDEN', 'You cannot do that.');
      return;
    }
    if (!userId) {
      sendError(res, 400, 'VALIDATION', 'User id is not valid.');
      return;
    }
    resetManagedMfa(db, actor, userId, auditFromRequest(req, res))
      .then((result) => {
        if (result === 'NOT_FOUND') {
          sendError(res, 404, 'NOT_FOUND', 'User was not found.');
          return;
        }
        res.status(204).end();
      })
      .catch(next);
  });

  route(router, 'get', '/vehicles', { roles: ['admin'] }, db, (req, res, next) => {
    const query = readQuery(req.query);
    const parsed = query ? listQuerySchema.omit({ q: true }).safeParse(query) : undefined;
    if (!parsed?.success) {
      sendError(res, 400, 'VALIDATION', 'The list query is not valid.');
      return;
    }
    listVehicles(db, { limit: parsed.data.limit ?? 50, cursorId: parsed.data.cursor ?? null })
      .then((page) => {
        res.status(200).json(page);
      })
      .catch(next);
  });

  route(router, 'post', '/vehicles', { roles: ['admin'] }, db, (req, res, next) => {
    const actor = actorFrom(res);
    if (!actor) {
      sendError(res, 403, 'FORBIDDEN', 'You cannot do that.');
      return;
    }
    const parsed = createVehicleSchema.safeParse(req.body);
    if (!parsed.success) {
      sendError(res, 400, 'VALIDATION', 'The vehicle is not valid.');
      return;
    }
    createVehicle(
      db,
      actor,
      {
        registration: parsed.data.registration,
        description: blankToNull(parsed.data.description) ?? null,
      },
      auditFromRequest(req, res),
    )
      .then((result) => {
        if ('status' in result) {
          sendConflict(res, result);
          return;
        }
        res.status(201).json({ vehicle: result });
      })
      .catch(next);
  });

  route(router, 'patch', '/vehicles/:id', { roles: ['admin'] }, db, (req, res, next) => {
    const actor = actorFrom(res);
    const vehicleId = userIdFrom(req);
    if (!actor) {
      sendError(res, 403, 'FORBIDDEN', 'You cannot do that.');
      return;
    }
    if (!vehicleId) {
      sendError(res, 400, 'VALIDATION', 'Vehicle id is not valid.');
      return;
    }
    const parsed = patchVehicleSchema.safeParse(req.body);
    if (!parsed.success) {
      sendError(res, 400, 'VALIDATION', 'The vehicle is not valid.');
      return;
    }
    updateVehicle(
      db,
      actor,
      vehicleId,
      {
        registration: parsed.data.registration,
        description: blankToNull(parsed.data.description),
      },
      auditFromRequest(req, res),
    )
      .then((result) => {
        if (result === 'NOT_FOUND') {
          sendError(res, 404, 'NOT_FOUND', 'Vehicle was not found.');
          return;
        }
        if ('status' in result) {
          sendConflict(res, result);
          return;
        }
        res.status(200).json({ vehicle: result });
      })
      .catch(next);
  });

  route(router, 'post', '/vehicles/:id/deactivate', { roles: ['admin'] }, db, (req, res, next) => {
    if (!jsonBodyIsEmpty(req.body)) {
      sendError(res, 400, 'VALIDATION', 'The request is not valid.');
      return;
    }
    const actor = actorFrom(res);
    const vehicleId = userIdFrom(req);
    if (!actor) {
      sendError(res, 403, 'FORBIDDEN', 'You cannot do that.');
      return;
    }
    if (!vehicleId) {
      sendError(res, 400, 'VALIDATION', 'Vehicle id is not valid.');
      return;
    }
    deactivateVehicle(db, actor, vehicleId, auditFromRequest(req, res))
      .then((result) => {
        if (result === 'NOT_FOUND') {
          sendError(res, 404, 'NOT_FOUND', 'Vehicle was not found.');
          return;
        }
        res.status(204).end();
      })
      .catch(next);
  });

  return router;
}

function setActive(db: Pool, req: Request, res: Response, active: boolean): Promise<void> {
  if (!jsonBodyIsEmpty(req.body)) {
    sendError(res, 400, 'VALIDATION', 'The request is not valid.');
    return Promise.resolve();
  }
  const actor = actorFrom(res);
  const userId = userIdFrom(req);
  if (!actor) {
    sendError(res, 403, 'FORBIDDEN', 'You cannot do that.');
    return Promise.resolve();
  }
  if (!userId) {
    sendError(res, 400, 'VALIDATION', 'User id is not valid.');
    return Promise.resolve();
  }
  return setUserActive(db, actor, userId, active, auditFromRequest(req, res)).then((result) => {
    if (result === 'NOT_FOUND') {
      sendError(res, 404, 'NOT_FOUND', 'User was not found.');
      return;
    }
    if (result !== 'OK') {
      sendConflict(res, result);
      return;
    }
    res.status(204).end();
  });
}

/**
 * WHY: any signed-in person can read active plates for the submit form. The handler returns
 * id and registration only, so a driver does not receive descriptions or deactivated vehicles.
 */
export function createVehicleReadRouter(deps: { db: Pool }): Router {
  const { db } = deps;
  const router = createRouter();

  route(router, 'get', '/active', 'authenticated', db, (req, res, next) => {
    const query = readQuery(req.query);
    const parsed = query ? activeQuerySchema.safeParse(query) : undefined;
    if (!parsed?.success) {
      sendError(res, 400, 'VALIDATION', 'The list query is not valid.');
      return;
    }
    const cursor = parsed.data.cursor;
    const afterRegistration = cursor === undefined ? null : decodeRegistrationCursor(cursor);
    if (cursor !== undefined && afterRegistration === null) {
      sendError(res, 400, 'VALIDATION', 'The list query is not valid.');
      return;
    }
    listActiveVehicles(db, { limit: parsed.data.limit ?? 50, afterRegistration })
      .then((page) => {
        res.status(200).json({
          vehicles: page.vehicles,
          nextCursor: page.nextCursor === null ? null : encodeRegistrationCursor(page.nextCursor),
        });
      })
      .catch(next);
  });

  return router;
}

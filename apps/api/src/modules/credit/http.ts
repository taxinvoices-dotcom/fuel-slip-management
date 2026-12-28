import { MoneyError, optionalNoteSchema, parseMoney } from '@fsms/shared';
import { Router, type Request, type Response } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { withTransaction } from '../../db/tx.ts';
import { AppError, errorBody } from '../../lib/errors.ts';
import { queryKeysAllowed } from '../../lib/input.ts';
import { route, type ActiveAccount } from '../../middleware/authz.ts';
import { record } from '../audit/record.ts';
import { requestId } from '../auth/audit-request.ts';
import {
  insertCredit,
  listCredit,
  lockCredit,
  markCreditVoided,
  readCreditSummary,
  type CreditEntry,
  type CreditType,
} from './queries.ts';

const datePattern = /^\d{4}-\d{2}-\d{2}$/;

function isRealDate(value: string): boolean {
  if (!datePattern.test(value)) {
    return false;
  }
  const [yearText, monthText, dayText] = value.split('-');
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

const createSchema = z
  .object({
    type: z.enum(['top_up', 'balance']),
    amount: z.string(),
    effectiveFrom: z.string(),
    note: optionalNoteSchema,
  })
  .strict();

const voidSchema = z
  .object({
    reason: z.string().trim().min(1).max(500),
  })
  .strict();

const idSchema = z.string().uuid();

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

function snapshot(entry: CreditEntry): Record<string, unknown> {
  return {
    type: entry.type,
    amount: entry.amount,
    effectiveFrom: entry.effectiveFrom,
    note: entry.note,
    voidedAt: entry.voidedAt,
  };
}

/**
 * WHY: cents stay integers until they become the decimal string the NUMERIC column stores.
 * Number() would turn 10.10 into a float. A negative result is rejected before this runs.
 */
function centsToDecimal(cents: bigint): string {
  const whole = cents / 100n;
  const fraction = (cents % 100n).toString().padStart(2, '0');
  return `${whole.toString()}.${fraction}`;
}

function parseCreate(body: unknown): {
  type: CreditType;
  amount: string;
  effectiveFrom: string;
  note: string | null;
} {
  const parsed = createSchema.safeParse(body);
  if (!parsed.success || !isRealDate(parsed.data.effectiveFrom)) {
    throw new AppError('VALIDATION', 400, 'The credit entry is not valid.');
  }
  let cents: bigint;
  try {
    cents = parseMoney(parsed.data.amount);
  } catch (error) {
    if (error instanceof MoneyError) {
      throw new AppError(
        'VALIDATION',
        400,
        'Enter the amount in rands and cents, such as 10000.00.',
      );
    }
    throw error;
  }
  if (cents < 0n) {
    throw new AppError('VALIDATION', 400, 'A credit amount cannot be negative.');
  }
  if (parsed.data.type === 'top_up' && cents === 0n) {
    throw new AppError('VALIDATION', 400, 'A top-up has to be more than zero.');
  }
  const note = parsed.data.note;
  return {
    type: parsed.data.type,
    amount: centsToDecimal(cents),
    effectiveFrom: parsed.data.effectiveFrom,
    note: note === undefined || note.length === 0 ? null : note,
  };
}

/**
 * WHY: finance and admin record Engen credit and read what remains. A driver must not see the
 * company balance. Create and void write the audit row in the same transaction as the credit
 * row, so a saved entry cannot exist without its history. Void sets voided_at and never deletes.
 */
export function createCreditRouter(deps: { db: Pool }): Router {
  const router = Router();
  const db = deps.db;
  const finance = { roles: ['finance', 'admin'] } as const;

  route(router, 'post', '/credit', finance, db, (req: Request, res: Response, next) => {
    const account = accountFrom(res);
    let input: ReturnType<typeof parseCreate>;
    try {
      input = parseCreate(req.body);
    } catch (error) {
      if (error instanceof AppError) {
        sendError(res, error);
        return;
      }
      next(error);
      return;
    }
    withTransaction(deps.db, async (client) => {
      const entry = await insertCredit(client, { ...input, enteredBy: account.id });
      await record(client, {
        actor: { id: account.id, role: account.role },
        action: 'credit_recorded',
        entityType: 'engen_credit',
        entityId: entry.id,
        after: snapshot(entry),
        req,
      });
      return entry;
    })
      .then((entry) => {
        res.status(201).json(entry);
      })
      .catch(next);
  });

  route(router, 'get', '/credit/summary', finance, db, (req: Request, res: Response, next) => {
    if (!queryKeysAllowed(req.query, [])) {
      sendError(res, new AppError('VALIDATION', 400, 'The query is not valid.'));
      return;
    }
    readCreditSummary(deps.db)
      .then((summary) => {
        res.status(200).json(summary);
      })
      .catch(next);
  });

  route(router, 'get', '/credit', finance, db, (req: Request, res: Response, next) => {
    if (!queryKeysAllowed(req.query, [])) {
      sendError(res, new AppError('VALIDATION', 400, 'The query is not valid.'));
      return;
    }
    listCredit(deps.db)
      .then((entries) => {
        res.status(200).json({ entries });
      })
      .catch(next);
  });

  route(router, 'post', '/credit/:id/void', finance, db, (req: Request, res: Response, next) => {
    const account = accountFrom(res);
    const id = idSchema.safeParse(req.params.id);
    const parsed = voidSchema.safeParse(req.body);
    if (!id.success || !parsed.success) {
      sendError(res, new AppError('VALIDATION', 400, 'The void request is not valid.'));
      return;
    }
    withTransaction(deps.db, async (client) => {
      const before = await lockCredit(client, id.data);
      if (!before) {
        throw new AppError('NOT_FOUND', 404, 'That credit entry was not found.');
      }
      if (before.voidedAt !== null) {
        throw new AppError('ALREADY_VOIDED', 409, 'That credit entry is already voided.');
      }
      const after = await markCreditVoided(client, id.data);
      await record(client, {
        actor: { id: account.id, role: account.role },
        action: 'credit_voided',
        entityType: 'engen_credit',
        entityId: after.id,
        before: snapshot(before),
        after: snapshot(after),
        reason: parsed.data.reason,
        req,
      });
      return after;
    })
      .then((entry) => {
        res.status(200).json(entry);
      })
      .catch((error: unknown) => {
        if (error instanceof AppError) {
          sendError(res, error);
          return;
        }
        next(error);
      });
  });

  return router;
}

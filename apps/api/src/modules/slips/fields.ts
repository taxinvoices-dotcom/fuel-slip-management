import { MoneyError, parseMoney, slipNumberSchema, type FuelType } from '@fsms/shared';
import { z } from 'zod';
import { AppError } from '../../lib/errors.ts';

const MAX_AMOUNT_CENTS = 10_000_000n;
const MAX_LITRES_CENTS = 99_999_999n;

const SLIP_FORM_KEYS = new Set([
  'amount',
  'fuelType',
  'vehicleId',
  'litres',
  'slipNumber',
  'idempotencyKey',
  'confirmDuplicate',
]);

const slipFormSchema = z.object({
  amount: z.string().min(1).max(20),
  fuelType: z.enum(['petrol', 'diesel']),
  vehicleId: z.string().uuid().optional(),
  litres: z.string().min(1).max(20).optional(),
  slipNumber: slipNumberSchema.optional(),
  idempotencyKey: z.string().uuid(),
  confirmDuplicate: z.string().optional(),
});

export type SlipForm = {
  amount: string;
  fuelType: FuelType;
  vehicleId: string | null;
  litres: string | null;
  slipNumber: string | null;
  idempotencyKey: string;
  confirmDuplicate: boolean;
};

/**
 * WHY: cents stay integers. Number() would turn 10.10 into a float and the stored NUMERIC
 * could differ by a cent. The text form is what the database and the response both use.
 * A negative result cannot be formatted, because an amount below zero is rejected earlier.
 */
export function centsToDecimal(cents: bigint): string {
  const whole = cents / 100n;
  const fraction = (cents % 100n).toString().padStart(2, '0');
  return `${whole.toString()}.${fraction}`;
}

function textField(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function invalidAmount(): AppError {
  return new AppError('VALIDATION', 400, 'Enter an amount from 0.01 to 100000.00.');
}

/**
 * WHY: the column is NUMERIC(12,2) with a check from just above zero to 100000.
 * Parsing as cents rejects a third decimal, 1e3, and letters before the database sees them.
 * Zero and a negative amount are not a fuel purchase, so they use the same message.
 */
export function parseSlipAmount(input: string): string {
  let cents: bigint;
  try {
    cents = parseMoney(input);
  } catch (error) {
    if (error instanceof MoneyError) {
      throw invalidAmount();
    }
    throw error;
  }
  if (cents < 1n || cents > MAX_AMOUNT_CENTS) {
    throw invalidAmount();
  }
  return centsToDecimal(cents);
}

/**
 * WHY: litres are optional, and the column is NUMERIC(8,2) and must be above zero.
 * The money parser rejects a third decimal without using floating point. A value that
 * does not fit the column would otherwise fail the insert and look like a server fault.
 */
export function parseSlipLitres(input: string): string {
  let cents: bigint;
  try {
    cents = parseMoney(input);
  } catch (error) {
    if (error instanceof MoneyError) {
      throw new AppError(
        'VALIDATION',
        400,
        'Litres must be greater than 0 and have at most two decimal places.',
      );
    }
    throw error;
  }
  if (cents < 1n || cents > MAX_LITRES_CENTS) {
    throw new AppError(
      'VALIDATION',
      400,
      'Litres must be greater than 0 and have at most two decimal places.',
    );
  }
  return centsToDecimal(cents);
}

function validationMessage(path: PropertyKey | undefined): string {
  if (path === 'fuelType') {
    return 'Choose petrol or diesel.';
  }
  if (path === 'idempotencyKey') {
    return 'The upload is missing its idempotency key.';
  }
  if (path === 'vehicleId') {
    return 'The vehicle id is not valid.';
  }
  if (path === 'litres') {
    return 'Litres must be greater than 0 and have at most two decimal places.';
  }
  if (path === 'slipNumber') {
    return 'The slip number must be 40 characters or fewer.';
  }
  if (path === 'amount') {
    return 'Enter an amount from 0.01 to 100000.00.';
  }
  return 'Check the slip and try again.';
}

/**
 * WHY: the form is multipart text. A client may also send driverId, role, slipAt, or
 * uploadedAt. Ignoring those keys would hide the attempt, and a later change could start
 * trusting them. Rejecting an unknown key keeps the driver and the clock on the server.
 * Only the string "true" confirms a duplicate. Any other value leaves the check in place.
 */
export function readSlipForm(body: unknown): SlipForm {
  const source = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  for (const key of Object.keys(source)) {
    if (!SLIP_FORM_KEYS.has(key)) {
      throw new AppError('VALIDATION', 400, 'Check the slip and try again.');
    }
  }
  const parsed = slipFormSchema.safeParse({
    amount: textField(source.amount),
    fuelType: textField(source.fuelType),
    vehicleId: textField(source.vehicleId),
    litres: textField(source.litres),
    slipNumber: typeof source.slipNumber === 'string' ? source.slipNumber : undefined,
    idempotencyKey: textField(source.idempotencyKey),
    confirmDuplicate: textField(source.confirmDuplicate),
  });
  if (!parsed.success) {
    throw new AppError('VALIDATION', 400, validationMessage(parsed.error.issues[0]?.path[0]));
  }
  const value = parsed.data;
  return {
    amount: parseSlipAmount(value.amount),
    fuelType: value.fuelType,
    vehicleId: value.vehicleId ?? null,
    litres: value.litres === undefined ? null : parseSlipLitres(value.litres),
    slipNumber: value.slipNumber ?? null,
    idempotencyKey: value.idempotencyKey,
    confirmDuplicate: value.confirmDuplicate === 'true',
  };
}

import { z } from 'zod';
import { MoneyError, parseMoney } from './money.ts';
import { FUEL_TYPES, USER_ROLES } from './types.ts';

/**
 * WHY: an amount enters the system as text. Checking it here, with the same parser the server will use,
 * means a value with three decimal places is rejected before anyone stores it.
 */
export const moneyStringSchema = z.string().superRefine((value, context) => {
  try {
    parseMoney(value);
  } catch (error) {
    const message = error instanceof MoneyError ? error.message : 'Amount is not valid.';
    context.addIssue({ code: z.ZodIssueCode.custom, message });
  }
});

export const userRoleSchema = z.enum(USER_ROLES);
export const fuelTypeSchema = z.enum(FUEL_TYPES);

/**
 * WHY: unknown keys are rejected. A login body that also sends a role must not be accepted and then ignored,
 * because a later change might start trusting that field.
 * WHY: the password is capped at 200 characters so a huge body cannot be fed into a slow hash.
 */
export const loginRequestSchema = z
  .object({
    email: z.string().trim().email(),
    password: z.string().min(1).max(200),
  })
  .strict();

export type LoginRequest = z.infer<typeof loginRequestSchema>;

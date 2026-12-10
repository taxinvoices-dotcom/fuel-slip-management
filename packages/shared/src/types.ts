/**
 * WHY: these unions mirror the database enums in the PRD. They live here so a role or a fuel type
 * cannot be spelled one way in the browser and another way on the server.
 */

export const USER_ROLES = ['driver', 'finance', 'admin'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const FUEL_TYPES = ['petrol', 'diesel'] as const;
export type FuelType = (typeof FUEL_TYPES)[number];

export const SLIP_STATUSES = ['submitted', 'verified', 'queried'] as const;
export type SlipStatus = (typeof SLIP_STATUSES)[number];

export const CREDIT_TYPES = ['top_up', 'balance'] as const;
export type CreditType = (typeof CREDIT_TYPES)[number];

/** The signed-in person. The password hash never appears on this type. */
export type SessionUser = {
  id: string;
  name: string;
  role: UserRole;
};

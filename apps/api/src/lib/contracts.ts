import { formatMoney, loginRequestSchema } from '@fsms/shared';

// WHY: the API imports request shapes from @fsms/shared. A private copy in this app would let the two checks drift apart.
export const apiContracts = {
  loginRequestSchema,
  formatMoney,
};

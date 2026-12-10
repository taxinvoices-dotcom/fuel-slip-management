import { formatMoney, loginRequestSchema } from '@fsms/shared';

// WHY: the web app imports the same schemas the API will enforce. The form and the server then reject the same bad amount.
export const webContracts = {
  loginRequestSchema,
  formatMoney,
};

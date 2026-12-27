export type SlipSearch = {
  from: string;
  to: string;
  driverId: string;
  vehicleId: string;
  fuelType: string;
  status: string;
  amountExact: string;
  amountMin: string;
  amountMax: string;
  slipNumber: string;
};

const KEYS = [
  'from',
  'to',
  'driverId',
  'vehicleId',
  'fuelType',
  'status',
  'amountExact',
  'amountMin',
  'amountMax',
  'slipNumber',
] as const;

export const emptySlipSearch: SlipSearch = {
  from: '',
  to: '',
  driverId: '',
  vehicleId: '',
  fuelType: '',
  status: '',
  amountExact: '',
  amountMin: '',
  amountMax: '',
  slipNumber: '',
};

/**
 * WHY: the search lives in the query string so a finance user can bookmark it or send the
 * link. Empty fields stay out, and an exact amount drops the range so the API does not
 * reject the pair.
 */
export function readSlipSearch(params: URLSearchParams): SlipSearch {
  const search = { ...emptySlipSearch };
  for (const key of KEYS) {
    search[key] = params.get(key) ?? '';
  }
  if (search.amountExact !== '') {
    search.amountMin = '';
    search.amountMax = '';
  }
  return search;
}

export function writeSlipSearch(search: SlipSearch): URLSearchParams {
  const params = new URLSearchParams();
  for (const key of KEYS) {
    const value = search[key].trim();
    if (value !== '') {
      params.set(key, value);
    }
  }
  if (search.amountExact.trim() !== '') {
    params.delete('amountMin');
    params.delete('amountMax');
  }
  return params;
}

export function slipApiQuery(
  search: SlipSearch,
  extra: { cursor?: string; includeFilteredTotal?: boolean } = {},
): string {
  const params = writeSlipSearch(search);
  if (extra.includeFilteredTotal) {
    params.set('includeFilteredTotal', 'true');
  }
  if (extra.cursor) {
    params.set('cursor', extra.cursor);
  }
  const text = params.toString();
  return text === '' ? '' : `?${text}`;
}

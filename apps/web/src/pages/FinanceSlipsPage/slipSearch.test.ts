import { describe, expect, it } from 'vitest';
import { readSlipSearch, slipApiQuery, writeSlipSearch } from './slipSearch.ts';

describe('slip search', () => {
  it('round-trips filters through the query string', () => {
    const params = new URLSearchParams(
      'from=2026-12-01&to=2026-12-31&driverId=11111111-1111-4111-8111-111111111111&fuelType=diesel&status=submitted&amountMin=10.00&slipNumber=A1',
    );
    const search = readSlipSearch(params);
    expect(writeSlipSearch(search).toString()).toBe(params.toString());
    expect(slipApiQuery(search, { includeFilteredTotal: true })).toContain(
      'includeFilteredTotal=true',
    );
  });

  it('drops an amount range when an exact amount is set', () => {
    const search = readSlipSearch(
      new URLSearchParams('amountExact=850.50&amountMin=10.00&amountMax=20.00'),
    );
    expect(search.amountMin).toBe('');
    expect(writeSlipSearch(search).get('amountExact')).toBe('850.50');
    expect(writeSlipSearch(search).has('amountMin')).toBe(false);
  });
});

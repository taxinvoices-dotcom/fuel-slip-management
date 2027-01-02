import { describe, expect, it } from 'vitest';
import {
  SLIP_LIST_CACHE_MS,
  abandonSlipListRefresh,
  beginSlipListRefresh,
  clearSlipListCache,
  readSlipListCache,
  slipListCacheIsFresh,
  writeSlipListCache,
} from '../src/lib/slip-list-cache.ts';

describe('slip list cache', () => {
  it('returns a stored page until the short window ends', () => {
    clearSlipListCache();
    writeSlipListCache('slips:/api/finance/slips', '{"slips":[]}', 1_000);
    expect(readSlipListCache('slips:/api/finance/slips')).toBe('{"slips":[]}');
    expect(slipListCacheIsFresh('slips:/api/finance/slips', 1_000 + SLIP_LIST_CACHE_MS - 1)).toBe(
      true,
    );
    expect(slipListCacheIsFresh('slips:/api/finance/slips', 1_000 + SLIP_LIST_CACHE_MS)).toBe(
      false,
    );
    expect(readSlipListCache('slips:/api/finance/slips')).toBe('{"slips":[]}');
  });

  it('lets only one reader refresh a stale page', () => {
    clearSlipListCache();
    writeSlipListCache('slips:/api/finance/slips', '{"slips":["old"]}', 1_000);
    expect(beginSlipListRefresh('slips:/api/finance/slips')).toBe(true);
    expect(beginSlipListRefresh('slips:/api/finance/slips')).toBe(false);
    abandonSlipListRefresh('slips:/api/finance/slips');
    expect(beginSlipListRefresh('slips:/api/finance/slips')).toBe(true);
    expect(beginSlipListRefresh('missing')).toBe(false);
  });

  it('drops every stored page when a slip changes', () => {
    clearSlipListCache();
    writeSlipListCache('slips:/api/finance/slips', '{"slips":[{"id":"old"}]}', 5_000);
    clearSlipListCache();
    expect(readSlipListCache('slips:/api/finance/slips')).toBeUndefined();
  });

  it('keeps a different filter on its own key', () => {
    clearSlipListCache();
    writeSlipListCache('slips:/api/finance/slips', '{"slips":["all"]}', 8_000);
    writeSlipListCache('slips:/api/finance/slips?amountExact=10.00', '{"slips":["one"]}', 8_000);
    expect(readSlipListCache('slips:/api/finance/slips')).toBe('{"slips":["all"]}');
    expect(readSlipListCache('slips:/api/finance/slips?amountExact=10.00')).toBe(
      '{"slips":["one"]}',
    );
  });
});

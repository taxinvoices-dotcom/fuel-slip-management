import { describe, expect, it } from 'vitest';
import { formatRand } from './formatRand.ts';

describe('formatRand', () => {
  it('groups thousands with a space and keeps the cents', () => {
    expect(formatRand('12965.50')).toBe('R 12 965.50');
    expect(formatRand('10.10')).toBe('R 10.10');
    expect(formatRand('0.00')).toBe('R 0.00');
  });

  it('keeps a negative remaining credit signed', () => {
    expect(formatRand('-1250.00')).toBe('R -1 250.00');
  });
});

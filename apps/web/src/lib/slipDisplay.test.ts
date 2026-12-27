import { describe, expect, it } from 'vitest';
import { formatSast } from './slipDisplay.ts';

describe('slip display', () => {
  it('shows a UTC timestamp in Johannesburg time', () => {
    expect(formatSast('2026-12-23T10:00:00.000Z')).toContain('12:00');
    expect(formatSast('2026-12-23 10:00:00+00')).toContain('12:00');
  });
});

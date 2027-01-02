import { describe, expect, it } from 'vitest';
import {
  inclusiveDayCount,
  isIsoDate,
  MAX_SERIES_DAYS,
  rangeLabel,
} from '../src/modules/totals/range.ts';

describe('totals range', () => {
  it('accepts a real calendar date and rejects a day the month does not have', () => {
    expect(isIsoDate('2026-02-28')).toBe(true);
    expect(isIsoDate('2024-02-29')).toBe(true);
    expect(isIsoDate('2026-02-29')).toBe(false);
    expect(isIsoDate('2026-02-31')).toBe(false);
    expect(isIsoDate('2026-13-01')).toBe(false);
    expect(isIsoDate('2026-00-01')).toBe(false);
    expect(isIsoDate('2026-01-00')).toBe(false);
    expect(isIsoDate('2026-01-32')).toBe(false);
    expect(isIsoDate('01-12-2026')).toBe(false);
    expect(isIsoDate('2026-1-01')).toBe(false);
    expect(isIsoDate('x2026-12-01')).toBe(false);
    expect(isIsoDate('2026-12-01x')).toBe(false);
    // WHY: year 0000 matches the digit pattern, and Date rolls it to 1900. The year check
    // is the one that rejects it, because the month and the day still agree.
    expect(isIsoDate('0000-01-01')).toBe(false);
  });

  it('counts both ends of an inclusive range', () => {
    expect(inclusiveDayCount('2026-12-01', '2026-12-01')).toBe(1);
    expect(inclusiveDayCount('2026-12-01', '2026-12-02')).toBe(2);
    expect(inclusiveDayCount('2026-01-31', '2026-02-01')).toBe(2);
    expect(inclusiveDayCount('2026-01-01', '2026-02-09')).toBe(40);
    expect(inclusiveDayCount('2024-01-01', '2025-02-03')).toBe(400);
    expect(inclusiveDayCount('2024-01-01', '2025-02-04')).toBe(401);
    expect(MAX_SERIES_DAYS).toBe(400);
  });

  it('prints one day without a second date', () => {
    expect(rangeLabel('2026-12-01', '2026-12-01')).toBe('Tue 1 Dec');
    expect(rangeLabel('2026-11-30', '2026-12-06')).toBe('Mon 30 Nov to Sun 6 Dec');
  });

  it('returns the same day label when the date is asked for again', () => {
    expect(rangeLabel('2026-12-01', '2026-12-01')).toBe('Tue 1 Dec');
    expect(rangeLabel('2026-12-01', '2026-12-01')).toBe('Tue 1 Dec');
  });

  it('clears the day label cache after two years of dates and still prints the label', () => {
    const start = Date.UTC(2020, 0, 1);
    for (let offset = 0; offset <= 800; offset += 1) {
      const iso = new Date(start + offset * 86_400_000).toISOString().slice(0, 10);
      expect(rangeLabel(iso, iso).length).toBeGreaterThan(0);
    }
    expect(rangeLabel('2020-01-01', '2020-01-01')).toBe('Wed 1 Jan');
  });
});

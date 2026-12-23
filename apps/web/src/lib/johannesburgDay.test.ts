import { describe, expect, it } from 'vitest';
import { johannesburgToday, shiftIsoDate } from './johannesburgDay.ts';

describe('johannesburg day', () => {
  it('reads the calendar day in Africa/Johannesburg', () => {
    expect(johannesburgToday(new Date('2026-12-22T22:30:00.000Z'))).toBe('2026-12-23');
  });

  it('shifts a date across a month boundary', () => {
    expect(shiftIsoDate('2026-12-01', -1)).toBe('2026-11-30');
    expect(shiftIsoDate('2026-12-23', -29)).toBe('2026-11-24');
  });
});

import { describe, expect, it } from 'vitest';
import {
  johannesburgMonth,
  johannesburgToday,
  johannesburgWeek,
  shiftIsoDate,
} from './johannesburgDay.ts';

describe('johannesburg day', () => {
  it('reads the calendar day in Africa/Johannesburg', () => {
    expect(johannesburgToday(new Date('2026-12-22T22:30:00.000Z'))).toBe('2026-12-23');
  });

  it('shifts a date across a month boundary', () => {
    expect(shiftIsoDate('2026-12-01', -1)).toBe('2026-11-30');
    expect(shiftIsoDate('2026-12-23', -29)).toBe('2026-11-24');
  });

  it('starts the week on Monday and the month on the first', () => {
    expect(johannesburgWeek('2026-12-23')).toEqual({ from: '2026-12-21', to: '2026-12-27' });
    expect(johannesburgMonth('2026-12-23')).toEqual({ from: '2026-12-01', to: '2026-12-31' });
  });
});

import { describe, expect, it } from 'vitest';
import {
  johannesburgDayEnd,
  johannesburgDayStart,
  johannesburgMonth,
  johannesburgToday,
  johannesburgWeek,
  shiftIsoDate,
} from './johannesburgDay.ts';

describe('johannesburg day', () => {
  it('reads the calendar day in Africa/Johannesburg', () => {
    expect(johannesburgToday(new Date('2026-12-22T22:30:00.000Z'))).toBe('2026-12-23');
    expect(johannesburgToday(new Date('2026-12-22T22:30:00.000Z'))).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('shifts a date across a month boundary', () => {
    expect(shiftIsoDate('2026-12-01', -1)).toBe('2026-11-30');
    expect(shiftIsoDate('2026-12-23', -29)).toBe('2026-11-24');
  });

  it('starts the week on Monday and the month on the first', () => {
    expect(johannesburgWeek('2026-12-23')).toEqual({ from: '2026-12-21', to: '2026-12-27' });
    expect(johannesburgMonth('2026-12-23')).toEqual({ from: '2026-12-01', to: '2026-12-31' });
  });

  it('turns a Johannesburg date into the start and end of that day', () => {
    expect(johannesburgDayStart('2026-12-23')).toBe('2026-12-23T00:00:00.000+02:00');
    expect(johannesburgDayEnd('2026-12-23')).toBe('2026-12-23T23:59:59.999+02:00');
  });
});

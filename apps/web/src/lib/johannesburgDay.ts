/**
 * WHY: the chart is 30 Johannesburg calendar days. The phone clock may be in another
 * zone, so the day is read in Africa/Johannesburg and then shifted as a date, not as
 * a local timestamp.
 */
export function johannesburgToday(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Johannesburg',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/**
 * WHY: the week starts on Monday, matching WEEK_STARTS_ON. The weekday is read from the
 * calendar date itself, so a phone in another zone cannot move the Monday.
 */
export function johannesburgWeek(isoDate: string): { from: string; to: string } {
  const [year, month, day] = isoDate.split('-').map((part) => Number(part));
  const weekday = new Date(Date.UTC(year ?? 0, (month ?? 1) - 1, day ?? 1)).getUTCDay();
  const mondayOffset = weekday === 0 ? -6 : 1 - weekday;
  const from = shiftIsoDate(isoDate, mondayOffset);
  return { from, to: shiftIsoDate(from, 6) };
}

export function johannesburgMonth(isoDate: string): { from: string; to: string } {
  const [yearText, monthText] = isoDate.split('-');
  const year = Number(yearText);
  const month = Number(monthText);
  const from = `${yearText}-${monthText}-01`;
  const next =
    month === 12 ? `${year + 1}-01-01` : `${yearText}-${String(month + 1).padStart(2, '0')}-01`;
  return { from, to: shiftIsoDate(next, -1) };
}

export function shiftIsoDate(isoDate: string, days: number): string {
  const [year, month, day] = isoDate.split('-').map((part) => Number(part));
  const shifted = new Date(Date.UTC(year ?? 0, (month ?? 1) - 1, (day ?? 1) + days));
  const yyyy = String(shifted.getUTCFullYear());
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(shifted.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * WHY: the chart is 30 Johannesburg calendar days. The phone clock may be in another
 * zone, so the day is read in Africa/Johannesburg and then shifted as a date, not as
 * a local timestamp. The parts are joined here because en-CA is YYYY-MM-DD in Chromium
 * and MM/DD/YYYY in WebKit. A slash date makes the chart request NaN and the API refuses it.
 */
export function johannesburgToday(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Johannesburg',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const year = datePart(parts, 'year');
  const month = datePart(parts, 'month').padStart(2, '0');
  const day = datePart(parts, 'day').padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function datePart(parts: Intl.DateTimeFormatPart[], type: Intl.DateTimeFormatPartTypes): string {
  return parts.find((part) => part.type === type)?.value ?? '';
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

/**
 * WHY: the audit API compares timestamps, and a business day is a Johannesburg day.
 * SAST stays UTC+2 with no daylight saving, so the offset can be written on the date.
 * Sending a UTC midnight would drop the first two hours of the Johannesburg morning.
 */
export function johannesburgDayStart(isoDate: string): string {
  return `${isoDate}T00:00:00.000+02:00`;
}

export function johannesburgDayEnd(isoDate: string): string {
  return `${isoDate}T23:59:59.999+02:00`;
}

export function shiftIsoDate(isoDate: string, days: number): string {
  const [year, month, day] = isoDate.split('-').map((part) => Number(part));
  const shifted = new Date(Date.UTC(year ?? 0, (month ?? 1) - 1, (day ?? 1) + days));
  const yyyy = String(shifted.getUTCFullYear());
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(shifted.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

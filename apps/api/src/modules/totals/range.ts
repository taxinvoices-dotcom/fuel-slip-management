const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * WHY: the chart refuses a range longer than 400 days before it touches the database.
 * A year of daily points is enough for the screen, and an open-ended request would scan
 * every slip the company has kept.
 */
export const MAX_SERIES_DAYS = 400;

/**
 * WHY: a date is accepted only when the calendar agrees with the text. 2026-02-31 would
 * otherwise become March and move a month total onto the wrong month.
 */
export function isIsoDate(value: string): boolean {
  if (!ISO_DATE.test(value)) {
    return false;
  }
  const [yearText, monthText, dayText] = value.split('-');
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const utc = new Date(Date.UTC(year, month - 1, day));
  return (
    utc.getUTCFullYear() === year && utc.getUTCMonth() === month - 1 && utc.getUTCDate() === day
  );
}

/**
 * WHY: from and to are inclusive calendar dates. The count is the days a chart would draw,
 * so a one-day range is 1 and a 400-day range is the last one still allowed.
 */
export function inclusiveDayCount(from: string, to: string): number {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  return Math.round((end - start) / 86_400_000) + 1;
}

// WHY: 100 finance readers ask for the same day label on every totals poll. Building a new
// Intl formatter for each of those calls spends CPU on a string that does not change.
const DAY_LABEL_FORMAT = new Intl.DateTimeFormat('en-GB', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
});

const DAY_LABEL_CACHE_MAX = 800;
const dayLabels = new Map<string, string>();

/**
 * WHY: the label is a pure function of the calendar date. Caching it keeps a repeated poll
 * from formatting the same day again. The map is cleared when it grows past two years of
 * dates, so a long-running process cannot keep every date a client has ever asked for.
 */
function dayLabel(iso: string): string {
  const cached = dayLabels.get(iso);
  if (cached !== undefined) {
    return cached;
  }
  const parts = DAY_LABEL_FORMAT.formatToParts(new Date(`${iso}T00:00:00Z`));
  const weekday = parts.find((part) => part.type === 'weekday')?.value ?? '';
  const day = parts.find((part) => part.type === 'day')?.value ?? '';
  const month = parts.find((part) => part.type === 'month')?.value ?? '';
  const label = `${weekday} ${day} ${month}`;
  if (dayLabels.size >= DAY_LABEL_CACHE_MAX) {
    dayLabels.clear();
  }
  dayLabels.set(iso, label);
  return label;
}

/**
 * WHY: the screen prints the week the query actually used, for example "Mon 30 Nov to Sun 6 Dec".
 * Formatting stays here so the page does not recompute the week and drift from the SQL bounds.
 * A single day has no "to", because repeating the same date reads like a range of two days.
 */
export function rangeLabel(from: string, to: string): string {
  const start = dayLabel(from);
  if (from === to) {
    return start;
  }
  return `${start} to ${dayLabel(to)}`;
}

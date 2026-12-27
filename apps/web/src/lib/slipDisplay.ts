import { formatMoney, parseMoney } from '@fsms/shared';

/**
 * WHY: the amount stays a decimal string from the API. parseMoney turns it into cents
 * without a float, and formatMoney is the same rand text the rest of the app uses.
 */
export function formatSlipAmount(amount: string): string {
  try {
    return formatMoney(parseMoney(amount));
  } catch {
    return amount;
  }
}

/**
 * WHY: business_date is already a Johannesburg calendar day. Parsing it as a UTC
 * timestamp would move the day for a phone whose clock is not in that zone.
 */
export function formatBusinessDate(isoDate: string): string {
  const [year, month, day] = isoDate.split('-').map((part) => Number(part));
  if (!year || !month || !day) {
    return isoDate;
  }
  return new Intl.DateTimeFormat('en-ZA', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

/**
 * WHY: slip times are stored in UTC. Finance reads them in SAST, which is the business
 * zone, so a slip uploaded after 22:00 UTC still shows the Johannesburg evening.
 */
export function formatSast(iso: string): string {
  const withT = iso.includes('T') ? iso : iso.replace(' ', 'T');
  const normalised = /[+-]\d{2}$/.test(withT) ? `${withT}:00` : withT;
  const date = new Date(normalised);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return new Intl.DateTimeFormat('en-ZA', {
    timeZone: 'Africa/Johannesburg',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

export function fuelLabel(fuelType: string): string {
  if (fuelType === 'petrol') {
    return 'Petrol';
  }
  if (fuelType === 'diesel') {
    return 'Diesel';
  }
  return fuelType;
}

import { randomUUID } from 'node:crypto';

const JOHANNESBURG = 'Africa/Johannesburg';

/**
 * WHY: the folder month is a business month in Johannesburg, not UTC. A photo taken just
 * after midnight in South Africa would otherwise land in the previous month. The key is a
 * random id, so it cannot carry a driver's name, an amount, or the phone's filename. Those
 * values would put personal data into the object store and into every signed URL.
 */
export function photoObjectKey(now: Date, id: string = randomUUID()): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: JOHANNESBURG,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(now);
  const year = parts.find((part) => part.type === 'year')?.value;
  const month = parts.find((part) => part.type === 'month')?.value;
  if (year === undefined || month === undefined) {
    throw new Error('Could not format the photo key month.');
  }
  return `slips/${year}/${month}/${id}.jpg`;
}

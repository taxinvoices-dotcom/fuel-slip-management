import crypto from 'k6/crypto';

/**
 * WHY: each upload needs a new idempotency key. Reusing a key would return the first slip
 * and the run would stop measuring inserts.
 */
export function uuidv4() {
  const bytes = new Uint8Array(crypto.randomBytes(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [];
  for (let index = 0; index < bytes.length; index += 1) {
    const value = bytes[index];
    hex.push((value < 16 ? '0' : '') + value.toString(16));
  }
  const joined = hex.join('');
  return `${joined.slice(0, 8)}-${joined.slice(8, 12)}-${joined.slice(12, 16)}-${joined.slice(16, 20)}-${joined.slice(20)}`;
}

/**
 * WHY: Johannesburg is UTC+2 with no daylight saving. Adding two hours and reading the
 * UTC date gives the business day the totals endpoint expects.
 */
export function johannesburgToday() {
  const shifted = new Date(Date.now() + 2 * 60 * 60 * 1000);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  return `${year}-${month < 10 ? '0' : ''}${month}-${day < 10 ? '0' : ''}${day}`;
}

/**
 * WHY: the amount is built from integer cents. A float such as 10.1 would not match the
 * money string the API stores.
 */
export function centsToAmount(cents) {
  const whole = Math.floor(cents / 100);
  const fraction = cents % 100;
  return `${whole}.${fraction < 10 ? '0' : ''}${fraction}`;
}

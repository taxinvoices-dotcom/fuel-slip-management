const MONEY = /^-?\d+\.\d{2}$/;

/**
 * WHY: the screen shows the API decimal string. Splitting on the point and grouping the
 * whole part keeps every cent. Number() and toLocaleString on a float can change 0.10.
 */
export function formatRand(amount: string): string {
  if (!MONEY.test(amount)) {
    throw new Error('Amount must be a decimal string with two decimal places.');
  }
  const negative = amount.startsWith('-');
  const raw = negative ? amount.slice(1) : amount;
  const [whole = '0', fraction = '00'] = raw.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `R ${negative ? '-' : ''}${grouped}.${fraction}`;
}

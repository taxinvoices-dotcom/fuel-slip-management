const JOHANNESBURG = 'Africa/Johannesburg';

export type SlipNotice = {
  slipId: string;
  driverName: string;
  vehicle: string | null;
  amount: string;
  fuelType: string;
  slipAt: Date;
  appOrigin: string;
};

/**
 * WHY: the address is not part of the slip. A provider error that quotes the recipient
 * would put a full email address into the outbox and into Sentry. The stored text keeps
 * the failure and drops the address.
 */
export function redactEmailAddresses(text: string): string {
  return text.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]');
}

/**
 * WHY: finance reads this on a phone. The time is the South African clock, not UTC, so
 * a slip just after midnight is the day they expect. The link is the app page. The photo
 * and the storage key stay out, because a mailbox is outside the company's control.
 */
export function slipNoticeText(notice: SlipNotice): { subject: string; text: string } {
  const subject = `New fuel slip: R${notice.amount} ${notice.fuelType} by ${notice.driverName}`;
  const when = new Intl.DateTimeFormat('en-GB', {
    timeZone: JOHANNESBURG,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(notice.slipAt);
  const vehicle = notice.vehicle ?? 'none';
  const link = `${notice.appOrigin.replace(/\/$/, '')}/finance/slips/${notice.slipId}`;
  const text = [
    `Driver: ${notice.driverName}`,
    `Vehicle: ${vehicle}`,
    `Amount: R${notice.amount}`,
    `Fuel: ${notice.fuelType}`,
    `Time: ${when} SAST`,
    `Slip: ${link}`,
  ].join('\n');
  return { subject, text };
}

/**
 * WHY: the driver needs the earlier slip's clock time and rand amount to decide
 * whether this is a second fill-up. The time is shown in Johannesburg, which is
 * the business timezone, and the amount stays the decimal string from the API.
 */
export function duplicateQuestion(uploadedAt: string, amount: string): string {
  const time = formatJohannesburgTime(uploadedAt);
  const rand = amount === '' ? 'that amount' : `R${amount}`;
  return `This looks like a slip you already sent at ${time} for ${rand}. Is this a new slip?`;
}

export function formatJohannesburgTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return 'an earlier time';
  }
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Johannesburg',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

/**
 * WHY: the request log includes the URL. A user search can be an email address, and a full
 * address must not be written to the log. The path stays so the line is still useful.
 */
export function redactRequestUrl(url: string): string {
  return url.replace(/([?&]q=)[^&]*/gi, '$1[redacted]');
}

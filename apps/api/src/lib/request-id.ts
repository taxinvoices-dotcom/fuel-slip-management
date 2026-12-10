import { randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

const SAFE_REQUEST_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * WHY: the incoming id lets a load balancer and this API share one reference in the logs.
 * The pattern rejects spaces and newlines so a caller cannot forge a second log line,
 * and a missing or unsafe id is replaced rather than trusted.
 */
export function resolveRequestId(headers: IncomingHttpHeaders): string {
  const raw = headers['x-request-id'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value !== undefined && SAFE_REQUEST_ID.test(value)) {
    return value;
  }
  return randomUUID();
}

/**
 * WHY: one Node process uses one core for request handling. 200 finance readers in the spike
 * filled that core and the read p95 sat above 300 ms while the other cores were idle. Two
 * workers share the port and the Postgres session table. An unset or unusable value keeps
 * one process, so a normal deploy does not fork by accident. Eight is the ceiling because
 * more workers than this laptop can schedule would only add context switches.
 */
export function apiWorkerCount(raw: string | undefined): number {
  if (raw === undefined || raw.length === 0) {
    return 1;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 8) {
    return 1;
  }
  return value;
}

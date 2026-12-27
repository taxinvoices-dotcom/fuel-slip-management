export type AuditPair = {
  key: string;
  value: string;
};

/**
 * WHY: before and after arrive as JSON. A person reading the log needs key: value lines,
 * not a blob. Nested objects stay as JSON so a slip correction still shows the changed fields.
 */
export function snapshotPairs(value: unknown): AuditPair[] {
  if (value === null || value === undefined) {
    return [];
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return [{ key: 'value', value: formatAuditValue(value) }];
  }
  return Object.entries(value as Record<string, unknown>).map(([key, nested]) => ({
    key,
    value: formatAuditValue(nested),
  }));
}

function formatAuditValue(value: unknown): string {
  if (value === null) {
    return 'none';
  }
  if (typeof value === 'boolean') {
    return value ? 'yes' : 'no';
  }
  if (typeof value === 'string' || typeof value === 'number') {
    return String(value);
  }
  return JSON.stringify(value);
}

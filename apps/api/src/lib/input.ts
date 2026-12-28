/**
 * WHY: a write with no body is sent as {}. A body that also carries an unknown field must
 * not be ignored, or a later change could start trusting that field. Null and a missing
 * body are the same as {}.
 */
export function jsonBodyIsEmpty(body: unknown): boolean {
  if (body === undefined || body === null) {
    return true;
  }
  if (typeof body !== 'object' || Array.isArray(body)) {
    return false;
  }
  return Object.keys(body).length === 0;
}

/**
 * WHY: a list that only reads `cursor` must not ignore `limit=-1` or `name=`. An unknown
 * key and an empty value are the same class of bad input, and both are a 400 rather than
 * a page that looks successful.
 */
export function queryKeysAllowed(query: object, allowed: readonly string[]): boolean {
  const permit = new Set(allowed);
  for (const [key, value] of Object.entries(query)) {
    if (!permit.has(key) || typeof value !== 'string' || value.length === 0) {
      return false;
    }
  }
  return true;
}

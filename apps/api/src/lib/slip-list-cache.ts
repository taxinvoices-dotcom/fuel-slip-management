/** A finance list may be reused for this long. A new slip can be absent for at most this window. */
export const SLIP_LIST_CACHE_MS = 500;

const SLIP_LIST_CACHE_MAX = 100;

type CacheEntry = {
  expiresAt: number;
  body: unknown;
  refreshing: boolean;
};

const entries = new Map<string, CacheEntry>();

/**
 * WHY: 100 finance readers ask for the same newest-slip page on every poll. Repeating that
 * query and JSON build for each of them fills the pool and the event loop. Half a second is
 * short enough that a newly saved slip appears on the next poll, and a write clears the map
 * immediately so a correction is not hidden behind the timer. Totals are not stored here.
 * The money rule still computes those with SUM on every request.
 */
export function readSlipListCache(key: string): unknown | undefined {
  return entries.get(key)?.body;
}

/**
 * WHY: when the short window ends, every reader used to miss together and repeat the same
 * query. That stampede is the slow tail. A stale page is still served while one request
 * refreshes it. A write clears the map, so a correction is not served from the stale page.
 */
export function slipListCacheIsFresh(key: string, now = Date.now()): boolean {
  const hit = entries.get(key);
  return hit !== undefined && hit.expiresAt > now;
}

/**
 * WHY: only one refresh may run for a key. The other readers keep the stale page. A missing
 * key is not a refresh: the first reader has to wait for the database.
 */
export function beginSlipListRefresh(key: string): boolean {
  const hit = entries.get(key);
  if (hit === undefined || hit.refreshing) {
    return false;
  }
  hit.refreshing = true;
  return true;
}

/**
 * WHY: a failed refresh must not leave the key locked. The next reader can try the database
 * again, and until then the stale page is still the last successful read.
 */
export function abandonSlipListRefresh(key: string): void {
  const hit = entries.get(key);
  if (hit !== undefined) {
    hit.refreshing = false;
  }
}

/**
 * WHY: the cached body is the JSON text already sent to a finance reader. The map is capped
 * so a walk of many filter strings cannot grow without bound. The oldest key is dropped first.
 */
export function writeSlipListCache(key: string, body: unknown, now = Date.now()): void {
  if (entries.size >= SLIP_LIST_CACHE_MAX && !entries.has(key)) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) {
      entries.delete(oldest);
    }
  }
  entries.set(key, { expiresAt: now + SLIP_LIST_CACHE_MS, body, refreshing: false });
}

/**
 * WHY: a saved slip, a correction, a status change, or a void changes the list. Leaving the
 * old page in the map would show finance a row the database no longer has in that form.
 */
export function clearSlipListCache(): void {
  entries.clear();
}

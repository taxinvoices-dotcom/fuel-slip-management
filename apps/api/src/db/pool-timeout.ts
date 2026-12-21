/**
 * WHY: node-pg uses this sentence only when the pool is full and the waiter gives up.
 * A database that cannot be reached fails with a different message, so this one means
 * the process is busy rather than down.
 */
export const POOL_CHECKOUT_TIMEOUT_MESSAGE = 'timeout exceeded when trying to connect';

/**
 * WHY: the pool wait and a refused TCP connect must not share one answer. The wait
 * means every connection is held by a request that is still allowed to finish. Treating
 * that as a crash would make the phone drop a slip the next try can store.
 */
export function poolCheckoutTimedOut(error: unknown): boolean {
  return error instanceof Error && error.message === POOL_CHECKOUT_TIMEOUT_MESSAGE;
}

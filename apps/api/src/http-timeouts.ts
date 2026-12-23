/**
 * WHY: they must be longer than the load balancer's 60 second idle timeout, otherwise
 * users see random 502 errors. headersTimeout stays above keepAliveTimeout so Node does
 * not close the socket while the balancer is still sending headers.
 */
export const KEEP_ALIVE_TIMEOUT_MS = 65_000;
export const HEADERS_TIMEOUT_MS = 66_000;

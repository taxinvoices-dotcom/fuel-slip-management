/**
 * WHY: a mistyped host that contains prod or production would send this script at the
 * live ledger. The check runs before any login. The message does not repeat the URL.
 */
export function refuseProdTarget(baseUrl) {
  if (typeof baseUrl !== 'string' || baseUrl.length === 0) {
    throw new Error('LOAD_BASE_URL is missing.');
  }
  if (/prod/i.test(baseUrl)) {
    throw new Error('Refusing to run the load test because the URL contains prod or production.');
  }
}

export function baseUrl() {
  const value = __ENV.LOAD_BASE_URL || 'http://localhost:3000';
  refuseProdTarget(value);
  return value.replace(/\/$/, '');
}

export function appOrigin() {
  return __ENV.LOAD_ORIGIN || 'http://localhost:3000';
}

export function loadPassword() {
  return __ENV.LOAD_PASSWORD || 'dev-fuel-slip';
}

export function isSmoke() {
  return __ENV.LOAD_PROFILE === 'smoke';
}

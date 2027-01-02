import http from 'k6/http';
import { appOrigin, baseUrl } from './guard.js';

/**
 * WHY: k6 0.57 kept the session cookie for the rest of the login iteration and then
 * started the next iteration with an empty jar. A finance read without that cookie is
 * a 401, and the run would measure sign-in failures instead of totals. The cookie stays
 * in this VU variable and is sent on every later request. It is never printed.
 */
export function cookieHeaderFromJar() {
  const cookies = http.cookieJar().cookiesForURL(`${baseUrl()}/`);
  const value = cookies.fsid;
  if (Array.isArray(value) && value.length > 0 && typeof value[0] === 'string') {
    return `fsid=${value[0]}`;
  }
  if (typeof value === 'string' && value.length > 0) {
    return `fsid=${value}`;
  }
  return '';
}

export function requestHeaders(cookieHeader, json) {
  const headers = { Origin: appOrigin() };
  if (json) {
    headers['Content-Type'] = 'application/json';
  }
  if (cookieHeader) {
    headers.Cookie = cookieHeader;
  }
  return headers;
}

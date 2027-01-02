import http from 'k6/http';
import { check, fail, sleep } from 'k6';
import { SharedArray } from 'k6/data';
import { baseUrl, isSmoke, loadPassword } from './guard.js';
import { johannesburgToday } from './ids.js';
import { cookieHeaderFromJar, requestHeaders } from './session.js';
import { totpCode } from './totp.js';

// WHY: 500,000 rows when the company has far fewer is the headroom test. A query that is
// instant on the dev seed can miss the 300 ms bar once the year fills up.
const accounts = new SharedArray('finance-accounts', () => {
  if (__ENV.LOAD_FINANCE_ACCOUNTS_JSON) {
    return JSON.parse(__ENV.LOAD_FINANCE_ACCOUNTS_JSON);
  }
  if (__ENV.LOAD_FINANCE_EMAIL && __ENV.LOAD_FINANCE_TOTP_SECRET) {
    return [{ email: __ENV.LOAD_FINANCE_EMAIL, totpSecret: __ENV.LOAD_FINANCE_TOTP_SECRET }];
  }
  return JSON.parse(open('./.generated/finance-accounts.json'));
});

const amounts = new SharedArray('known-amounts', () => {
  if (__ENV.LOAD_AMOUNTS_JSON) {
    return JSON.parse(__ENV.LOAD_AMOUNTS_JSON);
  }
  return JSON.parse(open('./.generated/amounts.json'));
});

const smoke = isSmoke();

export const options = smoke
  ? {
      scenarios: {
        smoke: {
          executor: 'constant-vus',
          vus: 5,
          duration: '30s',
          exec: 'reads',
        },
      },
      thresholds: {
        http_req_failed: ['rate<0.001'],
        'http_req_duration{group:read}': ['p(95)<800'],
      },
    }
  : {
      scenarios: {
        // WHY: 100 users for 10 minutes is the sustained bar. The spike starts after that
        // hold so the two shapes do not add up to 300 people on one laptop.
        sustained: {
          executor: 'constant-vus',
          vus: 100,
          duration: '10m',
          exec: 'reads',
        },
        spike: {
          executor: 'ramping-vus',
          startTime: '10m',
          startVUs: 0,
          stages: [
            { duration: '1m', target: 200 },
            { duration: '2m', target: 200 },
            { duration: '30s', target: 0 },
          ],
          exec: 'reads',
        },
      },
      thresholds: {
        http_req_failed: ['rate<0.001'],
        'http_req_duration{group:read}': ['p(95)<300'],
      },
    };

export function setup() {
  const url = baseUrl();
  if (accounts.length === 0) {
    fail('No finance accounts were loaded. Run npm run load:setup first.');
  }
  if (amounts.length === 0) {
    fail('No known amounts were loaded. Run npm run load:setup first.');
  }
  if (!smoke && accounts.length < 200) {
    fail(
      'The full read run needs 200 finance accounts so each spike VU has its own authenticator.',
    );
  }
  return { url };
}

let signedIn = false;
let sessionCookie = '';

/**
 * WHY: login and the authenticator challenge run once per VU. Repeating them on every
 * iteration would measure Argon2, and a reused TOTP step would fail the next challenge.
 */
function signIn(url) {
  if (accounts.length < 1) {
    fail('No finance accounts were loaded.');
  }
  const account = accounts[(__VU - 1) % accounts.length];
  const login = http.post(
    `${url}/api/auth/login`,
    JSON.stringify({ email: account.email, password: loadPassword() }),
    {
      headers: requestHeaders('', true),
      tags: { name: 'login' },
    },
  );
  if (login.status !== 200) {
    fail(`Finance login failed with ${login.status}.`);
  }
  sessionCookie = cookieHeaderFromJar();
  let challenge = postChallenge(url, account.totpSecret);
  // WHY: setup may have used the current 30 second code to enrol this user. The API
  // rejects that step a second time. Waiting for the next step is the recovery.
  if (challenge.status !== 200) {
    sleep(31 - (Math.floor(Date.now() / 1000) % 30));
    challenge = postChallenge(url, account.totpSecret);
  }
  if (challenge.status !== 200) {
    fail(`Finance authenticator challenge failed with ${challenge.status}.`);
  }
  sessionCookie = cookieHeaderFromJar();
  signedIn = true;
}

function postChallenge(url, secret) {
  return http.post(`${url}/api/auth/mfa/challenge`, JSON.stringify({ code: totpCode(secret) }), {
    headers: requestHeaders(sessionCookie, true),
    tags: { name: 'mfa' },
  });
}

export function reads(data) {
  if (!signedIn) {
    signIn(data.url);
  }
  const headers = requestHeaders(sessionCookie, false);
  const roll = Math.random();
  // WHY: the weights 50/40/10 match a finance user who mostly watches totals, then pages
  // the slip list, and only sometimes searches one amount. Tagging group:read keeps an
  // upload sample from being averaged into this p95.
  if (roll < 0.5) {
    const response = http.get(
      `${data.url}/api/finance/totals?period=day&anchor=${johannesburgToday()}`,
      { headers, tags: { group: 'read', name: 'totals' } },
    );
    check(response, { 'totals 200': (result) => result.status === 200 });
    return;
  }
  if (roll < 0.9) {
    const response = http.get(`${data.url}/api/finance/slips`, {
      headers,
      tags: { group: 'read', name: 'slips' },
    });
    check(response, { 'slips 200': (result) => result.status === 200 });
    return;
  }
  const amount = amounts[Math.floor(Math.random() * amounts.length)];
  const response = http.get(
    `${data.url}/api/finance/slips?amountExact=${encodeURIComponent(amount)}`,
    { headers, tags: { group: 'read', name: 'search' } },
  );
  check(response, { 'search 200': (result) => result.status === 200 });
}

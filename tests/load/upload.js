import http from 'k6/http';
import { check, fail } from 'k6';
import { SharedArray } from 'k6/data';
import { baseUrl, isSmoke, loadPassword } from './guard.js';
import { centsToAmount, uuidv4 } from './ids.js';
import { cookieHeaderFromJar, requestHeaders } from './session.js';

// WHY: the photo is built once in setup and reused. Decoding a new JPEG on every
// iteration would measure the load generator, not the API.
const photo = open('./.generated/slip-1mb.jpg', 'b');

const drivers = new SharedArray('driver-emails', () => {
  if (__ENV.LOAD_DRIVER_EMAILS_JSON) {
    return JSON.parse(__ENV.LOAD_DRIVER_EMAILS_JSON);
  }
  return JSON.parse(open('./.generated/driver-emails.json'));
});

const smoke = isSmoke();

export const options = smoke
  ? {
      scenarios: {
        smoke: {
          executor: 'constant-vus',
          vus: 5,
          duration: '30s',
        },
      },
      thresholds: {
        http_req_failed: ['rate<0.001'],
        'http_req_duration{name:upload}': ['p(95)<2000'],
      },
    }
  : {
      scenarios: {
        // WHY: upload VUs are 20 and not 200. 200 simultaneous photo decodes would test
        // sharp's memory, not the driver's reality. A separate manual run at 50 is a
        // stress ceiling, and 50 is not the pass bar.
        upload: {
          executor: 'constant-vus',
          vus: 20,
          duration: '5m',
        },
      },
      thresholds: {
        http_req_failed: ['rate<0.001'],
        'http_req_duration{name:upload}': ['p(95)<2000'],
      },
    };

export function setup() {
  const url = baseUrl();
  if (drivers.length === 0) {
    fail('No driver accounts were loaded. Run npm run load:setup first.');
  }
  if (!smoke && drivers.length < 20) {
    fail('The full upload run needs 20 driver accounts.');
  }
  return { url };
}

let signedIn = false;
let sessionCookie = '';

function signIn(url) {
  const email = drivers[(__VU - 1) % drivers.length];
  const login = http.post(
    `${url}/api/auth/login`,
    JSON.stringify({ email, password: loadPassword() }),
    {
      headers: requestHeaders('', true),
      tags: { name: 'login' },
    },
  );
  if (login.status !== 200) {
    fail(`Driver login failed with ${login.status}.`);
  }
  sessionCookie = cookieHeaderFromJar();
  signedIn = true;
}

export default function (data) {
  if (!signedIn) {
    signIn(data.url);
  }
  const key = uuidv4();
  // WHY: the same driver sending the same photo or the same amount on the same day gets a
  // duplicate question. The amount and the key change every time. confirmDuplicate keeps
  // the reused 1 MB bytes from turning the run into 409 answers.
  const amount = centsToAmount(
    10000 + ((__VU * 100003 + __ITER * 97 + (Date.now() % 1000)) % 800000),
  );
  const response = http.post(
    `${data.url}/api/slips`,
    {
      photo: http.file(photo, 'slip.jpg', 'image/jpeg'),
      amount,
      fuelType: 'diesel',
      idempotencyKey: key,
      confirmDuplicate: 'true',
    },
    {
      headers: requestHeaders(sessionCookie, false),
      tags: { name: 'upload' },
    },
  );
  // WHY: the PRD 10 second figure includes a poor mobile network. That belongs to the
  // field check. This script measures server time on a fast local or staging network.
  check(response, { 'upload 201': (result) => result.status === 201 });
  console.log(`idempotency_key=${key}`);
}

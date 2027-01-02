# Testing

This note says how to run each test type on a laptop and in CI.

## What runs where

| Suite            | Command                                                | What it covers                                                                                   |
| ---------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| All workspaces   | `npm test`                                             | Shared, web, and API tests, with coverage gates                                                  |
| Shared           | `npm test -w @fsms/shared`                             | Money helper and request schemas                                                                 |
| Web              | `npm test -w @fsms/web`                                | Page and helper tests in jsdom                                                                   |
| API              | `npm test -w @fsms/api`                                | Seed and explain checks, then the Vitest suite                                                   |
| Integration only | `npm run test:integration -w @fsms/api`                | Vitest files that use Postgres and MinIO                                                         |
| Flaky check      | `npm run test:flaky-check`                             | The integration suite five times, shuffled                                                       |
| Mutation         | `npm run test:mutation`                                | Stryker on money, totals, credit, and password                                                   |
| Correctness      | `npm exec -w @fsms/api -- vitest run test/correctness` | 10,000-slip reconciliation, money properties, credit examples, time zones, and rejected rounding |
| Browser journeys | `npm run test:e2e`                                     | Playwright on the compose stack: phones, laptop, offline, finance, admin, and axe                |
| Load smoke       | k6 `LOAD_PROFILE=smoke` on `tests/load/read.js`        | 5 users for 30 seconds against the compose stack; pull requests run this as `load-smoke`         |
| Load full        | k6 on `tests/load/read.js` and `tests/load/upload.js`  | 100 finance readers, a spike to 200, and 20 drivers uploading a 1 MB photo                       |

Docker must be running for the API integration tests. The suite starts PostgreSQL 16 and MinIO once, then copies a migrated template database for each test file.

## Coverage

CI fails when coverage drops below these gates:

- API and shared: 85% statements, 80% branches
- 100% lines on `packages/shared/src/money.ts`
- 100% lines on `apps/api/src/modules/totals`, `apps/api/src/modules/credit`, and `apps/api/src/modules/auth/password.ts`

A failed test is not retried. `retry` is `0` in every Vitest config.

## Local runs

1. Start Docker.
2. From the repo root, run `npm test`.
3. To run one integration file: `npm exec -w @fsms/api -- vitest run test/totals.test.ts`. Vitest starts the shared containers if they are not already up.
4. To prove the files do not depend on order, run `npm run test:flaky-check`.
5. To run mutation testing: `npm run test:mutation`.
6. To run the correctness suite: `npm exec -w @fsms/api -- vitest run test/correctness`. The reconciliation prints `slips=10000 filters=200 differences=0`.

`NODE_ENV` must not stay `production` after a production build. Set it back to `test` or unset it before the suite.

On this Windows laptop, Application Control blocks the Argon2 native addon. Run the API suite and the mutation suite in the Linux `node:26-bookworm` image, with the Docker socket mounted, when the host cannot load Argon2.

## CI

The workflow installs, lints, typechecks, runs `npm test`, then runs `npm run test:mutation`. The API Vitest run uses `--sequence.shuffle`. Coverage thresholds fail the job. The mutation score must stay at or above 80%.

A second job writes `docs/openapi.json` from the zod schemas, starts the API on the test database, and runs Schemathesis three times: a driver cookie, then a finance cookie, then an admin cookie. Stateful and negative generation are on. The job fails on a 5xx response, a body that does not match the documented schema, or a response slower than 2 seconds. `npm run openapi` writes the same file on a laptop. `GET /api/openapi.json` serves it whenever `NODE_ENV` is not `production`.

A third job starts `docker compose -f docker-compose.yml -f docker-compose.e2e.yml`, installs Chromium and WebKit, and runs `npm run test:e2e`. The journeys use the database `fsms_e2e`, so the 500000-slip performance set on the laptop database stays out of the way. Each test creates its own users through the admin API. Trace, screenshot, and video are kept when a test fails. On a laptop, stop `npm run dev` first so port 3000 is free, then run the same command. On this Windows laptop, Application Control blocks the WebKit libraries `brotlidec.dll` and `libcurl.dll`, so the `iphone` project cannot launch here. Start the stack on Windows, then run that project in a Linux container with `FSMS_E2E_STACK_READY=1`. That flag stops the container from calling compose, because a compose bind from the container would mount an empty folder. Mount a Docker volume over `apps/web/test-results` and set `PLAYWRIGHT_OUTPUT_DIR` to that folder, because a trace write onto the Windows project folder can fail with a permission error. The CI job uses Linux and starts the stack itself.

`npm run test:mutation` starts Postgres and MinIO once, then runs Stryker. Each mutant reuses that pair.

## Load tests

The full numbers belong on the 500,000-slip database. Leave that set in place. The commands are:

```text
docker compose up -d
npm run db:migrate
npm run db:seed
npm run db:seed:perf -- 500000
docker compose -f docker-compose.yml -f docker-compose.load.yml up -d --wait api
npm run load:setup
```

Then run k6 from the repo root. On a laptop without k6 installed, use the Grafana image. Share the API container network so the 1 MB upload stays on the Docker network. `host.docker.internal` on Docker Desktop adds enough send time to miss the 2 second upload bar even when the API itself is inside that bar.

```text
docker run --rm --network container:fsms-api-1 -v "$($PWD.Path):/work" -w /work -e LOAD_BASE_URL=http://127.0.0.1:3000 -e LOAD_ORIGIN=http://localhost:3000 grafana/k6:0.57.0 run tests/load/read.js
```

Use the same command with `tests/load/upload.js` for the upload run.

Write the UTC start time to `tests/load/results/started-at.txt` before the upload script, pass `--console-output tests/load/results/upload-keys.log`, then run `npm run load:verify`. Duplicate idempotency groups must be zero.

`npm run load:setup` ends with `VACUUM (ANALYZE) fuel_slips`. ANALYZE alone leaves the visibility map empty, and the totals index then fetches the heap. Vacuum does not delete the 500,000-slip set.

`LOAD_PROFILE=smoke` runs 5 users for 30 seconds. The read smoke threshold is p95 under 800 ms. The full read thresholds stay at p95 under 300 ms and an error rate under 0.1%. Do not raise a threshold to match a slow result.

The load overlay raises login, API, and upload ceilings because every virtual user signs in from one address. It also points the API at database `fsms` and starts two API workers with 30 database connections each. Stop the browser-journey API first if port 3000 is already taken. The scripts refuse a URL that contains `prod` or `production`.

Pull requests run the `load-smoke` job. The full staging run is the `Load` workflow, started by hand, against `LOAD_BASE_URL`. That workflow also needs `LOAD_ORIGIN`, `LOAD_PASSWORD`, `LOAD_FINANCE_ACCOUNTS_JSON`, `LOAD_DRIVER_EMAILS_JSON`, and `LOAD_AMOUNTS_JSON`. Both workflows run `chmod -R a+rwX tests/load/results` before k6, because the Grafana image runs as user `k6` and cannot write a runner-owned directory with mode 755.

## Factories and the clock

`apps/api/test/factories.ts` creates a user, a vehicle, a slip, and a credit row. `apps/api/test/clock.ts` freezes `Date` with Vitest fake timers so lock-outs, session expiry, and Johannesburg day boundaries land on an exact instant.

## Surviving mutants

The full mutation run scored 94.71%. A later run of the totals HTTP file scored 96.67% after the vehicle-filter test was added. Every mutant below survived because the changed code still returns the same result. No test can kill an equivalent mutant.

### `packages/shared/src/money.ts`

- Line 25, `cents < 0n` changed to `cents <= 0n`. Zero is its own absolute value, so both branches return `0`.
- Lines 38, 51, and 53, optional chaining removed from `match.groups`. A successful match always has named groups, and a failed match already stops at `match?.`.
- Line 39, `||` changed to `&&`, and `whole === undefined` changed to `false`. The pattern only matches when `whole` is present, so a successful match never reaches that check.
- Line 47, the ten-digit guard removed. Eleven digits before the point already exceed `NUMERIC(12,2)`, and `assertInRange` throws the same overflow error.
- Line 54, `assertInRange(signed)` removed. Ten digits cannot exceed the maximum, and eleven digits are already rejected by the length guard.

### `apps/api/src/modules/auth/password.ts`

- Line 73, `trim()` removed from each blocklist line. The committed list has no leading or trailing spaces.
- Line 91, `localPart !== undefined` changed to `true`. `split('@')[0]` always returns a string.
- Line 97, `/\s+/` changed to `/\s/`. A double space produces an empty part, and an empty part is shorter than the identity limit, so it is ignored.

### `apps/api/src/modules/credit/http.ts`

- Line 20, the date pattern anchors removed. A prefix or suffix makes `Number(...)` into `NaN`, and the calendar check still rejects the date.
- Line 32, the month check or the day check replaced with `true`. An impossible day rolls into the next month, so the other check still fails.
- Lines 139 and 213, the `AppError` branch skipped or emptied. The empty branch falls through to `next(error)`, and the app error handler returns the same status, code, and message.

### `apps/api/src/modules/totals/http.ts`

- Lines 102 and 104, `some` changed to `every`. A bad series request produces one issue, so `some` and `every` agree.
- Line 141, the non-string query check skipped or emptied. An array query still fails the schema and returns 400.
- Line 133, the vehicle filter dropped. `apps/api/test/totals.test.ts` puts a slip on a second vehicle and expects the filter to hide it. That test kills this mutant.

### `apps/api/src/modules/totals/range.ts`

- Line 1, the date anchors removed. The calendar check rejects the leftover text.
- Line 24, the month check or the day check replaced with `true`. A rolled date fails the other check.
- Lines 45 to 47, the missing-part fallback and the optional chaining. `en-GB` always returns weekday, day, and month for a real date, and the weekday part is first.

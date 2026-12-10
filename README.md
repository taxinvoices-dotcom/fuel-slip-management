# Fuel Slip Management System

Drivers photograph an Engen fuel slip, type the amount in rand and the fuel type, and submit it. Finance is told at once and sees day, week and month totals to compare with the credit the company holds at Engen. Three roles use it: driver, finance and administrator.

This repository is the scaffold only. Sign-in, slip upload and the finance screens are later changes. The shared package already owns money and the request shapes, because those must be the same in the browser and on the server.

## Prerequisites

- Node.js 26.14, the version in `.nvmrc` (Active LTS)
- npm 11
- Docker, with the Docker Compose plugin
- Git

## Run it locally

From this folder, in PowerShell:

```powershell
Copy-Item .env.example .env
npm install
docker compose up -d
npm run dev
```

`npm run dev` runs the API and the web app together. The API listens on port 3000. The web app listens on port 5173 and proxies `/api` to that API, so the browser uses one origin. Open http://localhost:5173 for the placeholder screens. Sign-in and slip capture are not built yet.

Useful addresses once the containers are up:

| Service       | Address                            |
| ------------- | ---------------------------------- |
| Postgres      | `localhost:5432` (database `fsms`) |
| MinIO S3 API  | http://localhost:9000              |
| MinIO console | http://localhost:9001              |
| Mailpit inbox | http://localhost:8025              |

Mailpit's SMTP port is 1025. The bucket `fuel-slips` is created when MinIO becomes healthy.

Stop the containers with `docker compose down`. The database volume is kept. `docker compose down -v` deletes local data.

## Tests and checks

```powershell
npm test
npm run lint
npm run typecheck
npm run build
```

`npm test` runs the shared money tests, the API tests, and the web tests. Money is integer cents, never a floating-point number. `0.10 + 0.20` is `0.30`. The API tests check health responses and the database rules for slips. The web tests check that the login page renders and that an API error becomes an `ApiError`.

`npm run db:migrate` applies the SQL migrations. `npm run db:migrate down` reverses them. Seed commands are in the next section. The API tests also check the seed counts and that seeding stops when `NODE_ENV` is `production`.

## Seed data

Both seed commands refuse to run when `NODE_ENV` is `production`.

`npm run db:seed` loads a small development set: 1 admin, 2 finance users, 12 drivers, 10 vehicles with South African registrations such as `CA 123-456`, 300 slips over the last 90 days, and 3 Engen credit entries. Amounts fall between R150 and R1500, with petrol and diesel and a few queried and verified slips. Photo keys are placeholders. The command prints the dev login emails and the shared password. Passwords are stored with the same Argon2id hash the API uses. Running it again leaves the existing rows in place.

`npm run db:seed:perf` loads the speed-test set. It inserts 200 drivers and 150 vehicles, then one `INSERT ... SELECT` from `generate_series` for the slips, then `ANALYZE`. The default is 500,000 slips spread over four years. Dates are weighted toward weekdays and daytime in Africa/Johannesburg. Pass a count to insert fewer rows:

```powershell
npm run db:seed:perf -- 500000
```

This command is separate so a normal seed does not load half a million rows. Running it again leaves the existing rows in place.

## Folder map

```text
apps/api/                 HTTP API workspace
  src/config/             environment parsing, added with the server
  src/db/                 database access
  src/middleware/         auth, errors, limits
  src/modules/            features, one folder each
  src/lib/                API helpers
  test/                   API tests
apps/web/                 browser workspace
  src/app/                router and providers
  src/pages/              screens
  src/components/         one folder per component
  src/styles/             global CSS
  src/lib/                browser helpers
packages/shared/          Money helper, zod request schemas, shared types
docs/                     design notes
scripts/                  database commands and seed scripts
.github/workflows/        CI workflows
.cursor/rules/            rules Cursor applies to later edits
```

## Commits

Commit messages follow Conventional Commits, for example `feat(shared): add money helper`. A message that does not follow that form is rejected. Lint and format run on the files you are committing.

Do not commit `.env`. Real passwords, API keys and real driver data do not belong in this repository.

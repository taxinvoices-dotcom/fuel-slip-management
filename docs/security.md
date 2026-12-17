# Access control

Every route is registered with `route()` and a policy: `public`, `authenticated`, or a list of roles. The guards run before the handler. A route added with `router.get` or `app.post` has no policy. The API test walks the Express stack and fails when it finds one.

`requireAuth` checks that the session has a user and timestamps. The idle and absolute limits are enforced earlier, in the session middleware, because those limits differ by role. It also loads the user row, at most once a minute. A disabled account can still pass until that minute ends. That skips a query on every request. The delay is bounded, so access ends without waiting for the idle timeout and without deleting the session row.

`requireRole` answers 403 with "You cannot do that." The message does not say which role was required.

## Driver slip queries

A driver may only read their own slips. Any SQL that returns slips for a driver must include `driver_id = $current_user` in the query text. The parameter is the signed-in user id, never a driver id taken from the query string. A check in the handler after the rows are loaded is not enough: one missed branch would return another driver's slip. The database condition still holds if the handler is wrong.

## Request hardening

The browser and the API share one origin. Responses carry a Content-Security-Policy that allows scripts, styles, and connections only from that origin. Images may also come from `blob:`, `data:`, and the photo storage origin in config. HSTS is one year with `includeSubDomains`. `Referrer-Policy` is `no-referrer`. `Permissions-Policy` allows the camera for this origin and denies the microphone and location. `X-Content-Type-Options` is `nosniff`. No CORS headers are sent.

POST, PUT, PATCH, and DELETE must send `Origin` equal to `APP_ORIGIN`, or a `Referer` whose origin is `APP_ORIGIN`. Anything else is 403 `ORIGIN_REJECTED`. POST, PUT, and PATCH must use `application/json`. `POST /api/slips` may also use `multipart/form-data`. A different type is 415.

`/api` allows 300 requests a minute from one address. `/api/auth` allows 60 a minute from one address, which is tighter than the general ceiling. Login and the authenticator challenge keep their own limits on top of that. `POST /api/slips` allows 60 uploads in 10 minutes for each signed-in user. A limited request is 429 `RATE_LIMITED` with `Retry-After`. `/healthz` is not counted.

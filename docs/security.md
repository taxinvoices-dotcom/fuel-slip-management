# Access control

Every route is registered with `route()` and a policy: `public`, `authenticated`, or a list of roles. The guards run before the handler. A route added with `router.get` or `app.post` has no policy. The API test walks the Express stack and fails when it finds one.

`requireAuth` checks that the session has a user and timestamps. The idle and absolute limits are enforced earlier, in the session middleware, because those limits differ by role. It also loads the user row, at most once a minute. A disabled account can still pass until that minute ends. That skips a query on every request. The delay is bounded, so access ends without waiting for the idle timeout and without deleting the session row.

`requireRole` answers 403 with "You cannot do that." The message does not say which role was required.

## Driver slip queries

A driver may only read their own slips. Any SQL that returns slips for a driver must include `driver_id = $current_user` in the query text. The parameter is the signed-in user id, never a driver id taken from the query string. A check in the handler after the rows are loaded is not enough: one missed branch would return another driver's slip. The database condition still holds if the handler is wrong.

# Deployment

Production traffic must go through a reverse proxy or a load balancer. The API process listens for HTTP behind that proxy. The proxy is what browsers connect to.

The proxy speaks HTTP/2 to the browser and TLS 1.2 or newer. It sends HSTS, so a later visit does not fall back to clear text. TLS older than 1.2 is not accepted.

`GET /metrics` is the Prometheus scrape. It is not a public page. A client on a private address may read it, and any other client must send `Authorization: Bearer` with `METRICS_TOKEN`. Do not publish `/metrics` through the public proxy.

The proxy adds an `X-Request-Id` header. The API keeps that value when it is a short token of letters, digits, `_`, and `-`, and returns it on the response. A missing or unsafe value is replaced. Logs on the proxy and the API then share one id.

The API container serves the built web app from `apps/web/dist` on the same origin as `/api`. Hashed files under `/assets` are cached for a year. `index.html` and `sw.js` are not cached, so a new build replaces the shell. `/api` responses are `Cache-Control: no-store`.

Photo URLs are signed links to object storage. They expire. The service worker does not cache them, and it does not cache `/api`.

# DaddyLive Solver

A small [FlareSolverr](https://github.com/FlareSolverr/FlareSolverr)-style browser
service for the Vantage DaddyLive plugin. The Worker cannot run a browser or
solve Cloudflare Turnstile, so this companion service runs a stealth headless
Chromium via Playwright and:

- solves the dembed embed page's Turnstile verification and captures its
  `/api/playlist-token` response (`token`, `ttl`, optional segment key `k`);
- relays manifest and segment requests through the same browser session, so the
  gated edge sees consistent cookies, TLS fingerprint and egress address;
- exposes a generic `request.get` command compatible with the FlareSolverr
  request/response shape for other challenged pages.

The Vantage Worker talks to it only when `DADDYLIVE_SOLVER_URL` is configured.
Without a solver the plugin keeps its original behavior (dembed players report
`dembed token required (Turnstile verification required)` and the other player
servers are used).

## Quick start

### Docker (recommended)

```bash
cd solver
# edit SOLVER_TOKEN in docker-compose.yml first
docker compose up -d --build
curl http://127.0.0.1:8191/health
```

Or with the Docker CLI:

```bash
docker build -t vantage-daddylive-solver .
docker run -d --name daddylive-solver -p 8191:8191 \
  -e SOLVER_TOKEN="$(openssl rand -hex 24)" \
  --shm-size=1g --restart unless-stopped vantage-daddylive-solver
```

### Node.js

```bash
cd solver
npm install
npx playwright install --with-deps chromium
SOLVER_TOKEN="$(openssl rand -hex 24)" PORT=8191 npm start
```

Requires Node.js 20+.

## Configure the Worker

Set the solver URL and the same bearer token in the Worker environment:

```bash
# Public HTTPS URL reachable from the Worker (or a Cloudflare Tunnel / private network).
npx wrangler secret put DADDYLIVE_SOLVER_TOKEN
```

Add a plain variable (Wrangler config or Cloudflare dashboard) and for local
development in `.dev.vars`:

```dotenv
DADDYLIVE_SOLVER_URL=http://127.0.0.1:8191
DADDYLIVE_SOLVER_TOKEN=the-same-token-as-SOLVER_TOKEN
```

`FLARESOLVERR_URL` / `FLARESOLVERR_TOKEN` are accepted as aliases. In local
development with a loopback solver URL, `ALLOW_PRIVATE_HOSTS=true` must also be
set. In production the solver URL is validated like any other upstream URL, so
use HTTPS (for example a VPS behind Caddy/nginx, or a Cloudflare Tunnel with an
access policy).

The Worker caches minted tokens (and renewal), remembers that a dembed edge must
be relayed through the solver, and caches solver clearance cookies/User-Agent in
memory per origin for up to 30 minutes. Restarting the solver container clears
its browser sessions; the Worker will simply re-solve on the next miss.

## API

All command requests are `POST /v1` with
`Authorization: Bearer <SOLVER_TOKEN>` (when `SOLVER_TOKEN` is configured) and a
JSON body. Responses look like:

```json
{ "status": "ok", "message": "Success", "solution": { ... } }
```

Command failures return HTTP 200 with `{"status":"error","message":"..."}`.
Missing/invalid auth returns `401`.

### `GET /health`

```json
{ "status": "ok", "version": "1.0.0", "browser": "idle", "queue": { "active": 0, "waiting": 0, "maxConcurrency": 2 } }
```

`browser` is `idle` (not launched yet), `starting`, `ready` or `closed`. `queue` reports browser slots in use, queued commands and the concurrency limit.

### `POST /relay` — raw binary relay

Same request body as `daddylive.fetch` (`pageUrl`, `url`, `referer`, `headers`, `anchor`, `timeoutMs`), authenticated with the same bearer token. Instead of wrapping the body in base64 JSON, the response body is the raw upstream bytes with metadata in headers: `x-solver-status`, `x-solver-url` (URI-encoded final URL), `x-solver-content-type`, `x-solver-user-agent` and `x-solver-cookies` (URI-encoded JSON cookie array). The Worker uses this for media segments and binary pages so large payloads don't need expensive base64 decoding in the Worker runtime.

### `POST /v1` — `daddylive.playlistToken`

```json
{
  "cmd": "daddylive.playlistToken",
  "pageUrl": "https://dembed.st/premiumtv/daddy.php?id=44",
  "targetUrl": "https://edge.example/api/playlist-token?slug=premium44",
  "referer": "https://dembed.st/premiumtv/daddy.php?id=44",
  "timeoutMs": 35000
}
```

The solver opens `pageUrl` in a persistent browser context for its origin (so
earlier Turnstile tickets/cookies are reused), lets the page's own player scripts
run Turnstile and request its token, and captures the token response. If the
player does not start automatically it clicks the player/video once and waits
again. If the page's Turnstile widget reports an error (for example `600010` when
Cloudflare rejects the automated browser), the command fails immediately instead
of waiting out the full timeout, so the Worker can cascade to another player
server.

Solution:

```json
{
  "token": "...",
  "ttl": 120,
  "k": "optional-base64url-segment-key",
  "url": "https://edge.example/api/playlist-token?slug=premium44",
  "pageUrl": "https://dembed.st/premiumtv/daddy.php?id=44",
  "targetUrl": "https://edge.example/api/playlist-token?slug=premium44",
  "cookies": [{ "name": "cf_clearance", "value": "...", "domain": ".edge.example", "path": "/" }],
  "userAgent": "Mozilla/5.0 ...",
  "solvedAt": "2026-01-01T00:00:00.000Z"
}
```

### `POST /v1` — `daddylive.fetch`

```json
{
  "cmd": "daddylive.fetch",
  "pageUrl": "https://dembed.st/premiumtv/daddy.php?id=44",
  "url": "https://edge.example/premium44/index.m3u8?t=...",
  "referer": "https://dembed.st/premiumtv/daddy.php?id=44",
  "headers": { "accept": "*/*" },
  "binary": true,
  "timeoutMs": 20000
}
```

Fetches `url` inside the browser session associated with `pageUrl` (navigates
the page; falls back to a same-origin scripted fetch if navigation is treated as
a download). Solution:

```json
{
  "url": "https://edge.example/premium44/index.m3u8?t=...",
  "status": 200,
  "headers": { "content-type": "application/vnd.apple.mpegurl" },
  "bodyBase64": "...",
  "encoding": "base64",
  "userAgent": "Mozilla/5.0 ..."
}
```

### `POST /v1` — `request.get` (FlareSolverr-style)

```json
{
  "cmd": "request.get",
  "url": "https://example.com/challenged-page",
  "maxTimeout": 30000,
  "headers": { "accept": "text/html" },
  "cookies": [{ "name": "session", "value": "...", "url": "https://example.com/" }],
  "responseEncoding": "base64"
}
```

Opens a fresh context, navigates to the URL, waits for a Cloudflare
interstitial/Turnstile widget to clear (or `maxTimeout`), and returns:

```json
{
  "url": "https://example.com/challenged-page",
  "status": 200,
  "headers": { "content-type": "text/html; charset=utf-8" },
  "response": "HTML text (when responseEncoding is text)",
  "responseBase64": "base64 bytes (when responseEncoding is base64)",
  "cookies": [{ "name": "cf_clearance", "value": "...", "domain": "..." }],
  "userAgent": "Mozilla/5.0 ..."
}
```

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8191` | HTTP listen port |
| `HOST` | `0.0.0.0` | HTTP listen address |
| `SOLVER_TOKEN` | unset | Required bearer token for `/v1`. Strongly recommended; without it anyone who can reach the service can drive the browser. |
| `SOLVER_HEADLESS` | `1` | `0` launches headed Chromium (use with `xvfb-run` if headless is detected). |
| `SOLVER_NO_SANDBOX` | `1` | Passes `--no-sandbox` to Chromium (needed in most containers). Set to `0` to enable the sandbox. |
| `SOLVER_MAX_CONCURRENCY` | `2` | Browser operations allowed at once; additional requests queue (a queue wait is capped at 8 s and aborted client requests are dropped). |
| `SOLVER_MAX_QUEUE` | `64` | Queued commands before replying `solver is busy`. |
| `SOLVER_SESSION_TTL_MS` | `1200000` (20 min) | Idle TTL for per-origin browser contexts (keeps dembed tickets warm). |
| `SOLVER_EXECUTABLE_PATH` | unset | Custom Chromium executable path (`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` also works). |

## Notes and limitations

- The dembed edge fingerprints TLS and ties tokens/tickets to the caller's
  address. That is why the plugin also relays manifests/segments through this
  service when direct Worker fetches are rejected, instead of only returning
  cookies.
- Turnstile is an upstream anti-bot check that changes frequently. A headless
  browser on a datacenter IP may still be asked to solve an interactive
  challenge or be rejected; try a residential egress/VPS or headed Chromium with
  `xvfb-run` if that happens. Treat solver failures as upstream availability
  issues: the plugin still falls back to the non-Turnstile player servers.
- The service is intentionally a browser relay. Keep it private (VPN, private
  network, authenticated Cloudflare Tunnel, firewall allow-list) and never
  expose it unauthenticated to the public internet.
- Only run this against content you are allowed to access, and respect the laws
  and terms of service that apply to you.

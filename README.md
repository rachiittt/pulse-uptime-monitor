# Pulse — uptime monitoring & public status pages

Pulse watches your websites and APIs around the clock. When something breaks it
opens an incident, alerts your team on Discord, Slack or any webhook, and shows
customers a public status page — the job that tools like UptimeRobot and
Better Stack charge for.

**Live demo:** [pulse.pulse-monitor.workers.dev](https://pulse.pulse-monitor.workers.dev) · [status page](https://pulse.pulse-monitor.workers.dev/status)

The same TypeScript core runs in two places:

- **Free on Cloudflare** — the whole app is one Durable Object (built-in SQLite,
  alarms, live streaming) and the UI is served as static assets. $0/month, no
  credit card, and sized to stay inside the free plan's daily quotas.
- **Self-hosted on Node.js** — one process with a SQLite file, in Docker or bare metal.

**Stack:** TypeScript · Hono · SQLite (Durable Object storage / better-sqlite3) · Cloudflare Workers & Durable Objects · Node.js 22 · React 19 · Vite · Server-Sent Events · Vitest · Docker · GitHub Actions

## Features

- **HTTP(S) monitors** — interval from 20 s (60 s on Cloudflare) to 1 h, timeout, expected status codes (`200-299,301`), optional keyword that must appear in the body.
- **Incident detection** — a monitor goes *down* only after N consecutive failures (no paging on a single network blip) and recovers on the first success. Incidents are dated to the *first* failed check, so downtime numbers are honest.
- **Live dashboard** — status, response-time sparklines and incident banners update in real time over Server-Sent Events.
- **Monitor analytics** — uptime for 24 h / 7 d / 30 d, p50 and p95 latency, a 24 h response-time chart with hover details, and a 90-day uptime history.
- **TLS certificate expiry** tracking on every HTTPS check (Node runtime).
- **Alerts** to Discord, Slack or a generic JSON webhook, with retries, exponential backoff and a delivery log.
- **Public status page** (`/status`) with an overall status banner, 90-day bars per service and recent incidents — without exposing URLs or internal error details.
- **Public landing page** (`/`) that explains the product and shows live data from the deployment.
- **Capacity budget** — an optional daily check budget, enforced when monitors are created or changed and shown on the dashboard.
- Responsive (works at 375 px), light and dark themes, keyboard accessible.

## Architecture

```mermaid
flowchart LR
  subgraph Core [Runtime-neutral core]
    S[Scheduler<br/>fixed-rate, capped] -->|probe| C[Checker]
    C --> R[Store.recordCheck<br/>one transaction + rollups]
    R --> H[Incident state machine]
    R --> B[Event bus]
    H -->|opened / resolved| A[Alerter<br/>retry + idempotency]
    API[Hono API<br/>auth · CSRF · validation · budget] --> R
  end
  subgraph CF [Cloudflare: one Durable Object]
    AL[Alarm] -->|tick| S
    DO[(SQLite storage)]
    FT[fetch transport]
  end
  subgraph N [Node: one process]
    T[Timer] -->|tick| S
    SQ[(better-sqlite3 file)]
    NT[raw-socket transport<br/>DNS-level SSRF guard, TLS]
  end
  R --- DO
  R --- SQ
  B -->|SSE| UI[React dashboard]
  API --> UI
  API --> SP[Status & landing pages]
  A --> W[(Discord / Slack / Webhook)]
```

Everything that differs between the runtimes sits behind three small interfaces:

| Port | Interface | Node | Cloudflare |
|---|---|---|---|
| Database | `SqlDatabase` (`server/sql.ts`) — the synchronous slice of better-sqlite3 the store uses | better-sqlite3 | Durable Object SQLite, adapted in `edge/do-sql.ts` |
| Outbound HTTP | `HttpTransport` (`server/transport.ts`) | raw sockets: DNS-level SSRF guard, TLS expiry (`http-client.ts`) | `fetch` (`fetch-transport.ts`) |
| Time | `Scheduler` with or without its own timer | `setInterval` tick | Durable Object alarm set to the next due check |

| Layer | Where | Notes |
|---|---|---|
| Composition | `server/core.ts`, `server/services.ts`, `edge/worker.ts` | One wiring function; each runtime passes in its database and transport. |
| Probe | `server/checker.ts` + a transport | The same test suite runs against both transports. |
| State machine | `server/health.ts` | Pure function — every transition is unit-tested. |
| Persistence | `server/schema.ts`, `server/store.ts` | Versioned migrations, schema constraints, rollup tables, indexes on every hot query. |
| Scheduling | `server/scheduler.ts` | Worker pool with a FIFO queue; reports when it next needs to wake. |
| Alerts | `server/alerts.ts` | Async, retried, idempotent. |
| HTTP API | `server/app.ts`, `server/validation.ts` | Hono (runs on both), zod validation at the boundary, consistent error shape. |
| UI | `web/src` | React, no UI framework; hand-built SVG charts; design tokens in `styles.css`. |

## Engineering decisions

**Correctness**
- *Atomic check recording.* Saving a check, updating the monitor's health, updating the hourly/daily rollups and opening/resolving an incident happen in a single SQLite transaction, so a crash can never leave a monitor "down" with no incident or totals that disagree with the raw data.
- *The database enforces invariants.* A partial unique index (`WHERE resolved_at IS NULL`) makes a second open incident for the same monitor impossible, and `CHECK` constraints reject invalid rows even if the API is bypassed.
- *Idempotent alerts.* Each (channel, incident, event) is reserved with a unique constraint before sending, so retries or duplicate triggers can't double-notify. 4xx responses aren't retried; 5xx and network errors are, with backoff.
- *Separate create/patch schemas.* Zod applies defaults even inside `.partial()`, which would silently reset fields on every PATCH — there's a regression test for it.

**Security**
- *SSRF protection.* A monitoring tool fetches user-supplied URLs, which is a classic way to reach internal services (e.g. cloud metadata at `169.254.169.254`). On Node, Pulse resolves DNS itself and refuses private, loopback, link-local and reserved ranges **at connect time**, so the address that's validated is the address that's connected to (DNS-rebinding safe). On Cloudflare, IP literals are checked and the network itself cannot reach private ranges. Opt out with `ALLOW_PRIVATE_TARGETS=true` for internal monitoring on Node.
- *Auth.* The admin password is kept only as a salted scrypt hash and compared in constant time. Sessions are random 256-bit tokens; only their SHA-256 is stored, so logout really revokes and a leaked database can't be replayed. Login is rate-limited.
- *Proxy-aware rate limiting.* Behind a proxy, the client IP is the `X-Forwarded-For` entry the proxy appended, trusted only when the connection comes from a private address. Taking the leftmost entry (what `trustProxy: true` does in most frameworks) lets an attacker bypass the limit by forging the header; a test proves the bypass is closed. On Cloudflare the edge-set `CF-Connecting-IP` is used.
- *CSRF.* `SameSite=Strict`, `HttpOnly` cookies plus a required custom header on every state-changing request.
- *Headers & limits.* Strict CSP, `X-Frame-Options: DENY`, `nosniff` on API and UI (one source of truth, also written to Cloudflare's `_headers`), 64 KB body limit, capped SSE connections.
- *Secret hygiene.* Webhook URLs (which embed tokens) are never returned by the API after creation; the public status page never exposes URLs or raw error messages.

**Performance and cost**
- *Rollups instead of scans.* Hourly and daily totals are kept in step with every check. Uptime for any window is exact — whole hours from the rollup, only the partial first hour from raw checks — and the 90-day page reads ~90 rows per service instead of up to 130,000. Raw checks can then be kept for days instead of months. Query-plan tests assert the hot queries use the per-monitor indexes.
- *Designed for the free plan.* Cloudflare's free plan allows 100,000 rows written per day. Each check writes about 8 rows (the check and its index entry, the monitor, two rollups, the alarm, and later its pruning), so the Cloudflare config sets a budget of 8,640 checks/day (e.g. 6 monitors every minute or 30 every 5 minutes). The API refuses monitors that would exceed it with a message saying what interval would fit, and alarms only move when the next due time changes.
- Fixed-rate scheduling with startup jitter on Node (no thundering herd), at most one in-flight check per monitor, a global concurrency cap, and on Cloudflare a per-alarm cap that stays under the 50-subrequest limit.
- Retention pruning deletes old checks in small batches per monitor so writes are never blocked for long.

## Getting started

Requires Node.js 22.12+.

```bash
npm install
cp .env.example .env        # then set ADMIN_PASSWORD
npm run build
npm start                   # http://localhost:3000
```

Development with hot reload (API on :3000, UI on :5173):

```bash
npm run dev
```

With Docker:

```bash
docker build -t pulse .
docker run -p 3000:3000 -e ADMIN_PASSWORD=change-me-please -v pulse-data:/data pulse
```

## Deploying free on Cloudflare

You need a free Cloudflare account (no credit card).

1. Log in once: `npx wrangler login` (opens your browser).
2. Set the admin password as a secret: `npx wrangler secret put ADMIN_PASSWORD`.
3. Deploy: `npm run deploy`. Wrangler prints your URL, e.g. `https://pulse.<your-subdomain>.workers.dev`.
4. Optional: set `SOURCE_URL` under `[vars]` in `wrangler.toml` to link your repository from the landing page.

Run the Cloudflare runtime locally (same `workerd` engine, local SQLite) with `npm run dev:edge`; it reads `.dev.vars` (for example `ADMIN_PASSWORD=...` and `COOKIE_SECURE=false`).

Logs: `npx wrangler tail`. If a daily free limit is ever reached, requests fail until midnight UTC — nothing is charged.

**Cloudflare runtime differences:** no TLS certificate expiry (`fetch` doesn't expose certificates), minimum interval 60 s, raw checks kept 7 days (rollups keep 30/90-day history), and the login rate limiter resets if the object is evicted.

## Configuration

All settings are environment variables (Node) or `[vars]`/secrets (Cloudflare), validated at startup (see `.env.example`).

| Variable | Default | Purpose |
|---|---|---|
| `ADMIN_PASSWORD` | — (required, ≥ 8 chars) | Dashboard password |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | Listen address (Node) |
| `DATABASE_PATH` | `data/pulse.db` | SQLite file (Node) |
| `ALLOW_PRIVATE_TARGETS` | `false` | Allow monitoring private network addresses |
| `TRUST_PROXY` | `false` | Behind a reverse proxy: take the client IP from `X-Forwarded-For` when the peer is a private address |
| `COOKIE_SECURE` | `true` in production | Send cookies only over HTTPS |
| `CHECK_CONCURRENCY` | `20` | Max simultaneous checks |
| `MIN_INTERVAL_SEC` | `20` | Shortest allowed check interval |
| `CHECK_BUDGET_PER_DAY` | unlimited | Cap on scheduled checks per day |
| `RETENTION_DAYS` | `90` | Raw check history to keep |
| `STATUS_PAGE_TITLE` | `System Status` | Public page title |
| `SOURCE_URL` | — | Link to the source code on the landing page |

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | API + UI with reload (Node) |
| `npm run dev:edge` | Build the UI and run the Cloudflare runtime locally |
| `npm run build` | Production build of UI and Node server into `dist/` |
| `npm start` | Run the Node production build |
| `npm run deploy` | Build the UI and deploy to Cloudflare |
| `npm test` | Vitest suite (unit, integration, end-to-end) |
| `npm run lint` / `npm run typecheck` | ESLint / TypeScript for server, web and edge |
| `npm run check` | Everything CI runs |
| `PULSE_PASSWORD=… node scripts/smoke.mjs <url>` | End-to-end smoke test against any running deployment |

## Testing

105 tests across six suites, all runnable offline:

- **State machine** — thresholds, flapping, recovery.
- **SSRF guard** — private/public ranges, IPv4-mapped IPv6 in both notations, and a regression test for a bug where an IPv6 rule blocked every IPv4 address.
- **Probe** — run twice, against the Node and the fetch transport, using a real local HTTP server: status specs, redirects, keyword checks, timeouts, connection refused, blocked hosts never contacted.
- **Store** — transactional incident lifecycle, rollups exact to the millisecond across hour boundaries, history surviving raw-data pruning, the v1→v2 migration backfill, query plans, cascades, constraints, percentiles, retention.
- **Scheduler** — concurrency cap, no overlapping checks, paused monitors, alarm mode (exact wake-up times, per-tick cap).
- **API** — auth, CSRF, rate limiting (including the forged `X-Forwarded-For` bypass), validation, budget and interval limits, lifecycle, public-page data hiding, secret masking, plus an end-to-end test: real HTTP target goes down → incident → webhook alert → recovery.

`scripts/smoke.mjs` exercises a running deployment end to end (UI headers, auth, SSRF refusal, a real check, the live SSE stream, the public page); it passes against both the Node build and the Cloudflare runtime.

## API

All endpoints are JSON. State-changing requests need the `X-Pulse-CSRF: 1` header.

| Method & path | Auth | Description |
|---|---|---|
| `POST /api/auth/login` · `POST /api/auth/logout` · `GET /api/auth/session` | — | Session management |
| `GET /api/monitors` · `POST /api/monitors` | ✓ | List (with 24 h uptime + recent checks) / create |
| `GET/PATCH/DELETE /api/monitors/:id` | ✓ | Detail with stats / update (incl. pause) / delete |
| `POST /api/monitors/:id/check` | ✓ | Run a check now |
| `GET /api/incidents?status=open\|all` | ✓ | Incidents |
| `GET/POST /api/channels` · `PATCH/DELETE /api/channels/:id` · `POST /api/channels/:id/test` | ✓ | Alert channels |
| `GET /api/deliveries` | ✓ | Alert delivery log |
| `GET /api/usage` | ✓ | Scheduled checks per day vs. the budget and interval floor |
| `GET /api/events` | ✓ | Server-Sent Events stream |
| `GET /api/public/status` | — | Public status page data |
| `GET /api/meta` | — | Runtime, title and source link (landing page) |
| `GET /api/health` | — | Liveness + scheduler stats |

## Limitations & roadmap

- Single admin, single location. Checks run from one place (on Cloudflare, wherever the Durable Object lives); multi-region probing would let incidents require agreement from several regions.
- Scaling past one instance would move scheduling to a queue (e.g. Postgres `SKIP LOCKED`, or one Durable Object per monitor group) with stateless workers.
- Planned: TCP/ping and DNS monitors, maintenance windows, multiple status pages, user accounts with roles, email alerts.

## License

MIT

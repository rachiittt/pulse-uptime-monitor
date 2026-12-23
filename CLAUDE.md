# Pulse — project guide for AI agents

Uptime monitoring with incident detection, alerts, a public status page and a landing page.
One runtime-neutral core (Hono API + scheduler + SQLite store) with two hosts:
Node.js (`server/index.ts`, better-sqlite3) and Cloudflare Workers (`edge/worker.ts`, one
Durable Object with SQLite storage and alarms). React UI built by Vite.

## Working protocol
1. Read the files you will change plus their callers and tests (`test/*.test.ts`).
2. Schema lives in `server/schema.ts` (`MIGRATIONS`). Never edit a shipped migration — append a new version. It must run on both better-sqlite3 and Durable Object SQLite.
3. Permissions: the `/api/*` middleware in `server/app.ts` requires a session for everything except `PUBLIC_API` (`/api/health`, `/api/meta`, `/api/auth/*`, `/api/public/*`). New public routes must be added there deliberately.
4. Validation: zod schemas in `server/validation.ts`; the DB has matching `CHECK` constraints. Interval floor and daily budget are enforced in `assertSchedulable` (app.ts).
5. Code under `server/` that the edge imports must not import Node-only modules (`better-sqlite3`, `node:fs`, `node:http`, `node:dns`, `pino`). Node-only code lives in `db.ts`, `http-client.ts`, `services.ts`, `index.ts`.
6. Run `npm run check` before calling anything done; for edge changes also run `npm run dev:edge` and `node scripts/smoke.mjs http://127.0.0.1:8787`.

## Layout
- `server/core.ts` — `createCore`: wires Store, Scheduler, Alerter, Auth, EventBus from a database + transport; `prune()` retention.
- `server/services.ts` — Node composition (`createServices`, used by tests). `edge/worker.ts` — Cloudflare composition, alarm loop, request routing.
- `server/sql.ts` — `SqlDatabase` interface + `toPositional`. `edge/do-sql.ts` — Durable Object SQLite adapter. `server/db.ts` — opens the Node SQLite file.
- `server/schema.ts` — migrations (v2 adds `checks_hourly` / `checks_daily` rollups). `server/store.ts` — all SQL; `recordCheck` is the one transaction that changes health and rollups.
- `server/transport.ts` — `HttpTransport` types. `server/http-client.ts` — Node transport (raw sockets, DNS-level SSRF guard, TLS expiry). `server/fetch-transport.ts` — Cloudflare transport.
- `server/netguard.ts` — blocked ranges, `assertTargetAllowed`, `validateTarget`. `server/checker.ts` — `runCheck` (needs a transport), `describeError`.
- `server/scheduler.ts` — fixed-rate, capped pool; `autoTick: false` + `nextDueAt()` + `settle()` for alarms. `server/alerts.ts` — retried, idempotent delivery.
- `server/app.ts` — Hono routes, security headers (`SECURITY_HEADERS`), client IP logic. `server/log.ts` — `Log` interface + `consoleLog`.
- `shared/` — types and formatters used by both server and web.
- `web/src/` — React app: `api.ts` (only place that calls fetch), `router.tsx`, `hooks.ts` (`useUsage`), `components/`, `pages/` (`Landing.tsx` for signed-out `/`), `styles.css` (design tokens, light + dark).
- `wrangler.toml` — Worker, Durable Object, assets, free-plan limits. `scripts/write-headers.ts` — writes `dist/web/_headers`. `scripts/smoke.mjs` — end-to-end check of a running deployment.

## Commands (verified)
- `npm install`, `npm run dev`, `npm run build`, `npm start`
- `npm run lint`, `npm run typecheck` (server, web, edge), `npm test` (104 passing, 1 skipped on purpose: the DNS-rebinding test only applies to the Node transport), `npm run check`
- `npm run dev:edge` (local Cloudflare runtime on :8787, reads `.dev.vars`), `npm run deploy` (needs `npx wrangler login` and `npx wrangler secret put ADMIN_PASSWORD`)
- `PULSE_PASSWORD=… node scripts/smoke.mjs <base-url>` — passes on Node and on `wrangler dev`.
- After `npm run build`, restart `npm start`: the UI's index.html is read at startup.
- Wrangler is pinned to 4.172.0: newer versions need Node ≥ 22.19.

## Rules
- Timestamps are epoch ms integers; days are UTC. Both drivers bind JS numbers as REAL — `CAST(... AS INTEGER)` when doing integer math on bound params.
- Uptime and daily bars read the rollups; only the partial first hour reads raw checks. Every raw-check query filters by `monitor_id` (there is no index on `checked_at` alone).
- On Cloudflare every row written counts toward 100k/day: avoid extra writes per check, and don't call `setAlarm` when the time hasn't moved earlier.
- Never return channel URLs (secrets) from the API; never expose monitor URLs or raw errors on the public page.
- Outbound requests go through the injected transport so the SSRF guard applies. Never use `fetchTransport` on Node (Node's fetch can reach localhost).
- Colours come from CSS variables in `styles.css`; status colours only for status. Every new view handles loading, empty and error states and works at 375 px.
- Tests use real local HTTP servers and `:memory:` databases — no external network.

## Mistakes to avoid
| Mistake | Instead |
|---|---|
| One zod schema with `.partial()` for PATCH | zod applies defaults inside partial; keep `patchMonitorSchema` default-free |
| Adding an IPv6 `::ffff:0:0/96` rule to the BlockList | Node matches IPv4 against it and blocks everything; mapped addresses are unwrapped in `isBlockedAddress` |
| Trusting the leftmost `X-Forwarded-For` entry | Clients forge it; use `nodeClientIp` (last entry, only from a private peer) or `CF-Connecting-IP` |
| Writing check/monitor/incident/rollup changes outside `recordCheck` | Keep the health transition and totals in that one transaction |
| `PRAGMA` or `BEGIN` in code that runs on Cloudflare | Not allowed in Durable Objects; use `db.transaction()`; pragmas only in `db.ts` |
| Importing a Node-only module from core code | Breaks the edge bundle; inject it from `services.ts` / `edge/worker.ts` |
| Relying on `setTimeout`/`setInterval` to keep work going on Cloudflare | Idle objects are evicted; schedule with the alarm (`rearm()`), and await work inside `alarm()` |
| Startup jitter on Cloudflare | Every alarm wake is a "start"; jitter would delay due checks and double the alarms |
| A form field the server can reject but the form doesn't render | Add a `FieldError`; unknown field errors fall back to the form-level message |

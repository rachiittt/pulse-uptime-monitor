import { isIP } from 'node:net';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import type { MonitorDetail, MonitorSummary, OverallStatus, PublicMeta, PublicStatus, Usage } from '../shared/types.js';
import { readCookie, RateLimiter, SESSION_COOKIE } from './auth.js';
import type { Services } from './core.js';
import { isBlockedAddress } from './netguard.js';
import { publicChannel } from './store.js';
import {
  budgetError,
  channelPatchSchema,
  channelSchema,
  checksPerDay,
  createMonitorSchema,
  HttpError,
  idParams,
  incidentsQuery,
  limitQuery,
  loginSchema,
  monitorComboErrors,
  parse,
  patchMonitorSchema,
} from './validation.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MAX_SSE_CLIENTS = 50;
const PUBLIC_CACHE_MS = 15_000;
const BODY_LIMIT = 64 * 1024;

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

/** Sent on every response. Also written to the static-asset `_headers` file for Cloudflare. */
export const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
  'content-security-policy': CSP,
};

/**
 * Behind a platform proxy (Render, a load balancer, nginx), trust only the
 * immediate peer, and only when it is a private address. The client IP is then
 * the entry that proxy appended to X-Forwarded-For. Taking the leftmost entry
 * instead would let anyone dodge the login rate limit by forging the header.
 */
export const trustPlatformProxy = (addr: string, hop: number) => hop === 0 && isIP(addr) !== 0 && isBlockedAddress(addr);

/** Client address for a request served by @hono/node-server. */
export function nodeClientIp(peer: string | undefined, forwardedFor: string | undefined, trustProxy: boolean): string {
  const socketIp = peer ?? 'unknown';
  if (!trustProxy || !trustPlatformProxy(socketIp, 0)) return socketIp;
  const last = forwardedFor?.split(',').map((s) => s.trim()).filter(Boolean).at(-1);
  return last && isIP(last) ? last : socketIp;
}

type NodeBindings = { incoming?: { socket?: { remoteAddress?: string } } };

export interface AppOptions {
  /** Client address used for login rate limiting. Defaults to the Node socket (+ trusted proxy). */
  clientIp?: (c: Context) => string;
  /** Node only: serves the built UI. Cloudflare serves it from static assets instead. */
  web?: { assets: MiddlewareHandler; indexHtml: string };
}

const PUBLIC_API = (path: string) =>
  path === '/api/health' || path === '/api/meta' || path.startsWith('/api/auth/') || path.startsWith('/api/public/');

const sessionToken = (c: Context) => readCookie(c.req.header('cookie'), SESSION_COOKIE);

async function jsonBody(c: Context): Promise<unknown> {
  const text = await c.req.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'invalid_json', 'Request body must be valid JSON');
  }
}

export type App = ReturnType<typeof buildApp>;

export function buildApp(services: Services, opts: AppOptions = {}) {
  const { config, store, scheduler, auth, bus, alerter, log } = services;
  const clientIp =
    opts.clientIp ??
    ((c: Context) =>
      nodeClientIp((c.env as NodeBindings | undefined)?.incoming?.socket?.remoteAddress, c.req.header('x-forwarded-for'), config.trustProxy));

  const app = new Hono();
  const openStreams = new Set<() => void>();

  // ---------- cross-cutting ----------

  app.use('*', async (c, next) => {
    await next();
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) c.res.headers.set(k, v);
    if (c.req.path.startsWith('/api/') && !c.res.headers.has('cache-control')) c.res.headers.set('cache-control', 'no-store');
  });

  app.use('/api/*', async (c, next) => {
    // CSRF defence in depth (on top of SameSite=Strict cookies): browsers can't
    // add custom headers to cross-site form posts without a CORS preflight.
    const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method);
    if (mutating && c.req.header('x-pulse-csrf') !== '1') throw new HttpError(403, 'csrf', 'Missing X-Pulse-CSRF header');
    if (!PUBLIC_API(c.req.path) && !auth.isValid(sessionToken(c))) {
      throw new HttpError(401, 'unauthorized', 'Please log in to continue');
    }
    await next();
  });

  app.use(
    '/api/*',
    bodyLimit({
      maxSize: BODY_LIMIT,
      onError: (c) => c.json({ error: { code: 'payload_too_large', message: 'Request body is too large' } }, 413),
    }),
  );

  app.onError((err, c) => {
    if (err instanceof HttpError) {
      return c.json({ error: { code: err.code, message: err.message, fields: err.fields } }, err.statusCode as 400);
    }
    if (err instanceof HTTPException && err.status < 500) {
      return c.json({ error: { code: 'bad_request', message: err.message } }, err.status);
    }
    log.error({ err, path: c.req.path }, 'unhandled error');
    return c.json({ error: { code: 'internal', message: 'Something went wrong on the server. Check the logs.' } }, 500);
  });

  // ---------- public routes ----------

  const loginLimiter = new RateLimiter(10, 15 * 60_000);
  let publicCache: { at: number; body: PublicStatus } | null = null;

  app.get('/api/health', (c) =>
    c.json({
      status: 'ok',
      runtime: services.runtime,
      monitors: store.countMonitors(),
      scheduler: scheduler.stats,
      uptimeSec: Math.round((Date.now() - services.startedAt) / 1000),
    }),
  );

  app.get('/api/meta', (c) => {
    const meta: PublicMeta = { runtime: services.runtime, title: config.statusPageTitle, sourceUrl: config.sourceUrl };
    return c.json(meta);
  });

  app.get('/api/auth/session', (c) => c.json({ authenticated: auth.isValid(sessionToken(c)) }));

  app.post('/api/auth/login', async (c) => {
    const ip = clientIp(c);
    const limit = loginLimiter.hit(ip);
    if (!limit.allowed) {
      c.header('retry-after', String(limit.retryAfterSec));
      throw new HttpError(429, 'rate_limited', `Too many attempts. Try again in ${Math.ceil(limit.retryAfterSec / 60)} min.`);
    }
    const { password } = parse(loginSchema, await jsonBody(c));
    if (!(await auth.verifyPassword(password))) {
      throw new HttpError(401, 'invalid_credentials', 'Incorrect password', { password: 'Incorrect password' });
    }
    loginLimiter.reset(ip);
    const { cookie } = auth.startSession();
    c.header('set-cookie', cookie);
    return c.json({ authenticated: true });
  });

  app.post('/api/auth/logout', (c) => {
    c.header('set-cookie', auth.endSession(sessionToken(c)));
    return c.json({ authenticated: false });
  });

  app.get('/api/public/status', (c) => {
    const now = Date.now();
    if (!publicCache || now - publicCache.at > PUBLIC_CACHE_MS) {
      publicCache = { at: now, body: buildPublicStatus(services, now) };
    }
    c.header('cache-control', `public, max-age=${PUBLIC_CACHE_MS / 1000}`);
    return c.json(publicCache.body);
  });

  // ---------- authenticated routes (guarded by the /api/* middleware above) ----------

  const mustGetMonitor = (id: number) => {
    const m = store.getMonitor(id);
    if (!m) throw new HttpError(404, 'not_found', 'Monitor not found');
    return m;
  };

  const assertTarget = async (url: string, field = 'url') => {
    const problem = await services.validateTarget(url);
    if (problem) throw new HttpError(400, 'validation_error', 'Some fields are invalid', { [field]: problem });
  };

  /** Enforces the interval floor and the daily check budget for a monitor's merged settings. */
  const assertSchedulable = (m: { id?: number; intervalSec: number; isPaused: boolean }) => {
    if (m.intervalSec < config.minIntervalSec) {
      throw new HttpError(400, 'validation_error', 'Some fields are invalid', {
        intervalSec: `Minimum interval on this server is ${config.minIntervalSec} seconds`,
      });
    }
    if (m.isPaused || config.checkBudgetPerDay === null) return;
    const used = store
      .listMonitors()
      .filter((o) => !o.isPaused && o.id !== m.id)
      .reduce((sum, o) => sum + checksPerDay(o.intervalSec), 0);
    const problem = budgetError(config.checkBudgetPerDay, used, m.intervalSec);
    if (problem) throw new HttpError(400, 'validation_error', 'Some fields are invalid', { intervalSec: problem });
  };

  app.get('/api/usage', (c) => {
    const active = store.listMonitors().filter((m) => !m.isPaused);
    const usage: Usage = {
      runtime: services.runtime,
      minIntervalSec: config.minIntervalSec,
      checksPerDay: Math.round(active.reduce((sum, m) => sum + checksPerDay(m.intervalSec), 0)),
      budgetPerDay: config.checkBudgetPerDay,
    };
    return c.json(usage);
  });

  app.get('/api/monitors', (c) => {
    const uptime = store.uptimeByMonitor(Date.now() - DAY);
    const list: MonitorSummary[] = store.listMonitors().map((m) => ({
      ...m,
      uptime24h: uptime.get(m.id) ?? null,
      recent: store.recentResults(m.id, 30),
    }));
    return c.json(list);
  });

  app.post('/api/monitors', async (c) => {
    const input = parse(createMonitorSchema, await jsonBody(c));
    const keyword = input.keyword ? input.keyword : null;
    const combo = monitorComboErrors({ ...input, keyword });
    if (combo) throw new HttpError(400, 'validation_error', 'Some fields are invalid', combo);
    assertSchedulable({ intervalSec: input.intervalSec, isPaused: false });
    await assertTarget(input.url);
    const monitor = store.createMonitor({ ...input, keyword });
    scheduler.schedule(monitor);
    bus.publish({ type: 'monitor', monitor });
    return c.json(monitor, 201);
  });

  app.get('/api/monitors/:id', (c) => {
    const { id } = parse(idParams, c.req.param());
    const monitor = mustGetMonitor(id);
    const now = Date.now();
    const detail: MonitorDetail = {
      monitor,
      uptime: { h24: store.uptime(id, now - DAY), d7: store.uptime(id, now - 7 * DAY), d30: store.uptime(id, now - 30 * DAY) },
      latency: store.latencyStats(id, now - DAY),
      latencySeries: store.latencySeries(id, now - DAY, now, 96),
      daily: store.dailyBars(90, now, [id]).get(id) ?? [],
      incidents: store.listIncidents({ monitorId: id, limit: 20 }),
      recentChecks: store.listChecks(id, 50),
    };
    return c.json(detail);
  });

  app.patch('/api/monitors/:id', async (c) => {
    const { id } = parse(idParams, c.req.param());
    const patch = parse(patchMonitorSchema, await jsonBody(c));
    const current = mustGetMonitor(id);
    if (patch.keyword === '') patch.keyword = null;
    const merged = { ...current, ...patch, keyword: patch.keyword !== undefined ? patch.keyword : current.keyword };
    const combo = monitorComboErrors(merged);
    if (combo) throw new HttpError(400, 'validation_error', 'Some fields are invalid', combo);
    // Only re-check scheduling limits when they could get worse (faster interval or resuming).
    if (patch.intervalSec !== undefined || patch.isPaused === false) assertSchedulable(merged);
    if (patch.url !== undefined && patch.url !== current.url) await assertTarget(patch.url);
    const monitor = store.updateMonitor(id, patch);
    if (!monitor) throw new HttpError(404, 'not_found', 'Monitor not found');
    scheduler.schedule(monitor);
    bus.publish({ type: 'monitor', monitor });
    return c.json(monitor);
  });

  app.delete('/api/monitors/:id', (c) => {
    const { id } = parse(idParams, c.req.param());
    if (!store.deleteMonitor(id)) throw new HttpError(404, 'not_found', 'Monitor not found');
    scheduler.remove(id);
    bus.publish({ type: 'monitor-deleted', id });
    return c.body(null, 204);
  });

  app.post('/api/monitors/:id/check', async (c) => {
    const { id } = parse(idParams, c.req.param());
    const monitor = mustGetMonitor(id);
    if (monitor.isPaused) throw new HttpError(409, 'paused', 'Resume the monitor before running a check');
    const result = await scheduler.checkNow(id);
    if (!result) throw new HttpError(409, 'busy', 'A check for this monitor is already running');
    return c.json({ monitor: result.monitor, check: result.check });
  });

  app.get('/api/monitors/:id/checks', (c) => {
    const { id } = parse(idParams, c.req.param());
    const { limit } = parse(limitQuery(500, 100), c.req.query());
    mustGetMonitor(id);
    return c.json(store.listChecks(id, limit));
  });

  app.get('/api/incidents', (c) => {
    const q = parse(incidentsQuery, c.req.query());
    return c.json(store.listIncidents({ openOnly: q.status === 'open', limit: q.limit }));
  });

  app.get('/api/channels', (c) => c.json(store.listChannels().map(publicChannel)));

  app.post('/api/channels', async (c) => {
    const input = parse(channelSchema, await jsonBody(c));
    await assertTarget(input.url);
    return c.json(publicChannel(store.createChannel(input)), 201);
  });

  app.patch('/api/channels/:id', async (c) => {
    const { id } = parse(idParams, c.req.param());
    const { enabled } = parse(channelPatchSchema, await jsonBody(c));
    const channel = store.setChannelEnabled(id, enabled);
    if (!channel) throw new HttpError(404, 'not_found', 'Channel not found');
    return c.json(publicChannel(channel));
  });

  app.delete('/api/channels/:id', (c) => {
    const { id } = parse(idParams, c.req.param());
    if (!store.deleteChannel(id)) throw new HttpError(404, 'not_found', 'Channel not found');
    return c.body(null, 204);
  });

  app.post('/api/channels/:id/test', async (c) => {
    const { id } = parse(idParams, c.req.param());
    const channel = store.getChannel(id);
    if (!channel) throw new HttpError(404, 'not_found', 'Channel not found');
    return c.json(await alerter.sendTest(channel));
  });

  app.get('/api/deliveries', (c) => {
    const { limit } = parse(limitQuery(200, 50), c.req.query());
    return c.json(store.listDeliveries(limit));
  });

  // Live updates over Server-Sent Events: one long-lived response per dashboard tab.
  let sseClients = 0;
  app.get('/api/events', (c) => {
    if (sseClients >= MAX_SSE_CLIENTS) throw new HttpError(503, 'too_many_streams', 'Too many open live connections');
    sseClients++;
    const encoder = new TextEncoder();
    let cleanup = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        const send = (text: string) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(text));
          } catch {
            cleanup();
          }
        };
        const unsubscribe = bus.subscribe((event) => send(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
        const heartbeat = setInterval(() => send(': ping\n\n'), 25_000);
        const close = () => {
          cleanup();
          try {
            controller.close();
          } catch {
            // already closed by the client
          }
        };
        cleanup = () => {
          if (closed) return;
          closed = true;
          sseClients--;
          clearInterval(heartbeat);
          unsubscribe();
          openStreams.delete(close);
        };
        openStreams.add(close);
        c.req.raw.signal.addEventListener('abort', cleanup, { once: true });
        send('retry: 3000\n\n');
      },
      cancel() {
        cleanup();
      },
    });
    return new Response(stream, {
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'x-accel-buffering': 'no',
      },
    });
  });

  // ---------- web UI (Node; Cloudflare serves static assets itself) ----------

  if (opts.web) app.use('*', opts.web.assets);

  app.notFound((c) => {
    if (opts.web && c.req.method === 'GET' && !c.req.path.startsWith('/api/')) return c.html(opts.web.indexHtml);
    return c.json({ error: { code: 'not_found', message: 'Not found' } }, 404);
  });

  return Object.assign(app, {
    /** Ends open live streams so the server can shut down promptly. */
    async close() {
      for (const close of [...openStreams]) close();
    },
  });
}

/** The anonymous status page: only public monitors, no URLs or error details. */
export function buildPublicStatus({ store, config }: Pick<Services, 'store' | 'config'>, now: number): PublicStatus {
  const monitors = store.listMonitors().filter((m) => m.isPublic);
  const daily = store.dailyBars(90, now, monitors.map((m) => m.id));
  const active = monitors.filter((m) => !m.isPaused);
  const down = active.filter((m) => m.status === 'down').length;
  const known = active.filter((m) => m.status === 'up' || m.status === 'down').length;

  let overall: OverallStatus = 'unknown';
  if (known > 0) overall = down === 0 ? 'operational' : down === active.length ? 'major_outage' : 'partial_outage';

  return {
    title: config.statusPageTitle,
    overall,
    generatedAt: now,
    monitors: monitors.map((m) => {
      const bars = daily.get(m.id) ?? [];
      const total = bars.reduce((a, b) => a + b.total, 0);
      const ok = bars.reduce((a, b) => a + b.ok, 0);
      return { id: m.id, name: m.name, status: m.status, uptime90d: total ? ok / total : null, daily: bars };
    }),
    incidents: store
      .listPublicIncidents(now - 14 * DAY, 20)
      .map((i) => ({ id: i.id, monitorName: i.monitorName, startedAt: i.startedAt, resolvedAt: i.resolvedAt })),
  };
}

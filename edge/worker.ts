import { DurableObject } from 'cloudflare:workers';
import { buildApp, type App } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { createCore, type Services } from '../server/core.js';
import { fetchTransport } from '../server/fetch-transport.js';
import { consoleLog } from '../server/log.js';
import { validateTarget } from '../server/netguard.js';
import { migrate } from '../server/schema.js';
import { durableObjectSql } from './do-sql.js';

/**
 * Pulse on Cloudflare's free plan.
 *
 * The whole app is one Durable Object: a single-threaded instance with its own
 * SQLite database that every API request is routed to. That keeps the design
 * of the Node server (one process, in-memory event bus, synchronous
 * transactions) intact:
 * - API requests and the live SSE stream are handled by the object;
 * - checks are driven by the object's alarm, set to the next due check, because
 *   ordinary timers do not keep an idle object alive;
 * - the React UI is served as static assets, which are free and never wake it.
 */

interface Env {
  PULSE: DurableObjectNamespace<PulseObject>;
  ASSETS: Fetcher;
}

/** Checks started per alarm: Cloudflare allows 50 outbound requests per invocation, and alerts need some. */
const MAX_CHECKS_PER_ALARM = 30;
const PRUNE_EVERY_MS = 6 * 3_600_000;
const MIN_ALARM_GAP_MS = 1_000;

export class PulseObject extends DurableObject<Env> {
  private services: Services | null = null;
  private app: App | null = null;
  private startupError: string | null = null;
  private alarmAt: number | null = null;
  private lastPruneAt = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      let config;
      try {
        config = loadConfig(stringVars(env));
      } catch (err) {
        // Most often a missing secret. Serve a clear message instead of crashing on every request.
        this.startupError = `${(err as Error).message}\nSet secrets with: npx wrangler secret put ADMIN_PASSWORD`;
        console.error(this.startupError);
        return;
      }
      const log = consoleLog(config.logLevel);
      const db = durableObjectSql(ctx.storage);
      migrate(db);
      this.services = await createCore({
        runtime: 'cloudflare',
        config,
        log,
        db,
        request: fetchTransport,
        validateTarget: (url, allowPrivate) => validateTarget(url, allowPrivate),
        scheduler: { autoTick: false, maxPerTick: MAX_CHECKS_PER_ALARM, startupJitter: false },
      });
      // Set by Cloudflare's edge on every request; clients cannot forge it.
      this.app = buildApp(this.services, { clientIp: (c) => c.req.header('cf-connecting-ip') ?? 'unknown' });
      this.services.scheduler.start();
      this.alarmAt = await ctx.storage.getAlarm();
      await this.rearm();
    });
  }

  override async fetch(request: Request): Promise<Response> {
    if (!this.app) {
      return Response.json({ error: { code: 'not_configured', message: this.startupError ?? 'Starting up' } }, { status: 503 });
    }
    const response = await this.app.fetch(request);
    await this.rearm(); // the request may have added, changed or removed a monitor
    return response;
  }

  override async alarm(): Promise<void> {
    this.alarmAt = null;
    if (!this.services) return;
    const { scheduler, alerter, log } = this.services;
    try {
      scheduler.tick();
      // Stay awake until the checks and any alerts they trigger have finished.
      await scheduler.settle();
      await alerter.idle();
      if (Date.now() - this.lastPruneAt > PRUNE_EVERY_MS) {
        this.lastPruneAt = Date.now();
        const counts = this.services.prune();
        if (counts.checks || counts.rollups || counts.sessions) log.info(counts, 'pruned old data');
      }
    } catch (err) {
      log.error({ err }, 'alarm failed');
    } finally {
      await this.rearm();
    }
  }

  /** Points the alarm at the next due check. Each setAlarm is a billed row write, so skip no-op moves. */
  private async rearm(): Promise<void> {
    if (!this.services) return;
    const next = this.services.scheduler.nextDueAt();
    if (next === null) {
      if (this.alarmAt !== null) await this.ctx.storage.deleteAlarm();
      this.alarmAt = null;
      return;
    }
    const at = Math.max(next, Date.now() + MIN_ALARM_GAP_MS);
    // An alarm that is already earlier just fires, finds nothing due, and re-arms.
    if (this.alarmAt !== null && this.alarmAt <= at) return;
    await this.ctx.storage.setAlarm(at);
    this.alarmAt = at;
  }
}

/** Plain-text vars and secrets only; bindings (objects) are not configuration. */
function stringVars(env: Env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string') out[k] = v;
  return out;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      return env.PULSE.get(env.PULSE.idFromName('pulse')).fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;

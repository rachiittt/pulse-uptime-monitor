import { EventEmitter } from 'node:events';
import type { LiveEvent, Monitor } from '../shared/types.js';
import { Alerter } from './alerts.js';
import { Auth } from './auth.js';
import { runCheck, type CheckOutcome } from './checker.js';
import type { Config } from './config.js';
import type { Log } from './log.js';
import { Scheduler } from './scheduler.js';
import type { SqlDatabase } from './sql.js';
import { Store } from './store.js';
import type { HttpTransport } from './transport.js';

/** In-process pub/sub that feeds the live dashboard (Server-Sent Events). */
export class EventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  publish(event: LiveEvent): void {
    this.emitter.emit('live', event);
  }

  subscribe(fn: (event: LiveEvent) => void): () => void {
    this.emitter.on('live', fn);
    return () => this.emitter.off('live', fn);
  }
}

export type Runtime = 'node' | 'cloudflare';

const DAY_MS = 86_400_000;
/** Hourly rollups back 30-day uptime; daily ones back the 90-day bars. */
const HOURLY_RETENTION_MS = 35 * DAY_MS;
const DAILY_RETENTION_MS = 400 * DAY_MS;

export interface Services {
  runtime: Runtime;
  config: Config;
  store: Store;
  bus: EventBus;
  scheduler: Scheduler;
  alerter: Alerter;
  auth: Auth;
  log: Log;
  /** Up-front check of a monitor or channel URL; returns a message if it is not allowed. */
  validateTarget: (url: string) => Promise<string | null>;
  startedAt: number;
  /** Applies retention: raw checks, rollups and expired sessions. */
  prune(now?: number): { checks: number; rollups: number; sessions: number };
  close(): Promise<void>;
}

export interface ServiceOverrides {
  runCheck?: (monitor: Monitor) => Promise<CheckOutcome>;
  alertRetryDelaysMs?: number[];
  tickMs?: number;
  now?: () => number;
}

export interface CoreDeps {
  runtime: Runtime;
  config: Config;
  log: Log;
  db: SqlDatabase;
  request: HttpTransport;
  validateTarget: (url: string, allowPrivate: boolean) => Promise<string | null>;
  scheduler?: { autoTick?: boolean; maxPerTick?: number; startupJitter?: boolean };
  overrides?: ServiceOverrides;
  onClose?: () => void;
}

/**
 * Wires the whole system together from runtime-specific parts (database,
 * HTTP transport). Used by the Node server, the Cloudflare Durable Object and
 * the integration tests.
 */
export async function createCore(deps: CoreDeps): Promise<Services> {
  const { config, log, overrides = {} } = deps;
  const store = new Store(deps.db);
  const bus = new EventBus();
  const alerter = new Alerter({
    store,
    allowPrivate: config.allowPrivateTargets,
    log,
    request: deps.request,
    retryDelaysMs: overrides.alertRetryDelaysMs,
  });

  const scheduler = new Scheduler({
    store,
    log,
    concurrency: config.checkConcurrency,
    tickMs: overrides.tickMs,
    now: overrides.now,
    autoTick: deps.scheduler?.autoTick,
    maxPerTick: deps.scheduler?.maxPerTick,
    startupJitter: deps.scheduler?.startupJitter,
    runCheck:
      overrides.runCheck ?? ((m) => runCheck(m, { allowPrivate: config.allowPrivateTargets, request: deps.request })),
    onResult: ({ monitor, check, transition }) => {
      bus.publish({ type: 'check', monitor, check });
      if (!transition) return;
      bus.publish({ type: 'incident', event: transition.kind, incident: transition.incident });
      log.warn({ monitorId: monitor.id, incidentId: transition.incident.id }, `incident ${transition.kind}`);
      alerter.notify({ event: transition.kind, monitor, incident: transition.incident });
    },
  });

  const auth = await Auth.create(store, config.adminPassword, config.cookieSecure);

  return {
    runtime: deps.runtime,
    config,
    store,
    bus,
    scheduler,
    alerter,
    auth,
    log,
    validateTarget: (url) => deps.validateTarget(url, config.allowPrivateTargets),
    startedAt: Date.now(),
    prune(now = Date.now()) {
      return {
        checks: store.pruneChecks(now - config.retentionDays * DAY_MS),
        rollups: store.pruneRollups(now - HOURLY_RETENTION_MS, now - DAILY_RETENTION_MS),
        sessions: store.pruneSessions(now),
      };
    },
    async close() {
      await scheduler.stop();
      await Promise.race([alerter.idle(), new Promise((r) => setTimeout(r, 5_000))]);
      deps.onClose?.();
    },
  };
}

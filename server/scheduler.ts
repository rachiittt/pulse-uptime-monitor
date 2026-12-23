import type { Log } from './log.js';
import type { Monitor } from '../shared/types.js';
import type { CheckOutcome } from './checker.js';
import type { RecordedCheck, Store } from './store.js';

export interface SchedulerDeps {
  store: Store;
  runCheck: (monitor: Monitor) => Promise<CheckOutcome>;
  onResult: (result: RecordedCheck) => void;
  concurrency: number;
  log: Log;
  now?: () => number;
  tickMs?: number;
  /**
   * false: no internal timer. The host calls tick() itself; on Cloudflare a
   * Durable Object alarm does, because timers don't keep an idle object alive.
   */
  autoTick?: boolean;
  /** Most checks started per tick (Cloudflare allows 50 outbound requests per invocation). */
  maxPerTick?: number;
  /**
   * Spread overdue monitors over a few seconds at start (default true). Off on
   * Cloudflare, where "start" happens whenever an evicted object is woken by
   * the alarm for a check that is due right now.
   */
  startupJitter?: boolean;
}

/**
 * Runs every active monitor on its own interval with a global concurrency cap.
 *
 * - Fixed-rate: the next run is planned from the previous *planned* time, so
 *   slow checks don't make the schedule drift.
 * - At most one in-flight check per monitor; a slow target can't pile up.
 * - Startup jitter spreads monitors out instead of firing all at once.
 * - Work beyond the concurrency cap waits in a FIFO queue.
 */
export class Scheduler {
  private readonly plan = new Map<number, { at: number; intervalMs: number }>();
  private readonly queued = new Set<number>();
  private readonly queue: number[] = [];
  private readonly inFlight = new Map<number, Promise<RecordedCheck | null>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopping = false;
  private readonly now: () => number;

  constructor(private readonly deps: SchedulerDeps) {
    this.now = deps.now ?? Date.now;
  }

  start(): void {
    const jitter = this.deps.startupJitter !== false;
    for (const monitor of this.deps.store.listMonitors()) this.schedule(monitor, { jitter });
    if (this.deps.autoTick !== false) this.timer = setInterval(() => this.tick(), this.deps.tickMs ?? 1000);
    this.deps.log.info({ monitors: this.plan.size, concurrency: this.deps.concurrency }, 'scheduler started');
  }

  /** (Re)plan a monitor after it is created, edited, paused or resumed. */
  schedule(monitor: Monitor, opts: { jitter?: boolean } = {}): void {
    if (monitor.isPaused) {
      this.remove(monitor.id);
      return;
    }
    const intervalMs = monitor.intervalSec * 1000;
    const now = this.now();
    const due = monitor.lastCheckedAt === null ? now : monitor.lastCheckedAt + intervalMs;
    const jitter = opts.jitter ? Math.floor(Math.random() * Math.min(intervalMs, 10_000)) : 0;
    this.plan.set(monitor.id, { at: Math.max(due, now) + jitter, intervalMs });
  }

  remove(monitorId: number): void {
    this.plan.delete(monitorId);
  }

  isRunning(monitorId: number): boolean {
    return this.inFlight.has(monitorId);
  }

  /** Runs a check immediately (the "Check now" button). Null if one is already running. */
  async checkNow(monitorId: number): Promise<RecordedCheck | null> {
    if (this.inFlight.has(monitorId)) return null;
    return this.run(monitorId);
  }

  get stats() {
    return { scheduled: this.plan.size, queued: this.queue.length, running: this.inFlight.size };
  }

  /** When the next check is due (epoch ms), or null if nothing is scheduled. Used to set wake-up alarms. */
  nextDueAt(): number | null {
    if (this.queue.length > 0) return this.now();
    let next: number | null = null;
    for (const [id, entry] of this.plan) {
      if (this.inFlight.has(id)) continue;
      if (next === null || entry.at < next) next = entry.at;
    }
    return next;
  }

  /** Resolves when nothing is queued or running. */
  async settle(): Promise<void> {
    while (this.inFlight.size > 0 || (this.queue.length > 0 && !this.stopping)) {
      await Promise.allSettled([...this.inFlight.values()]);
      if (this.inFlight.size === 0 && this.queue.length > 0) this.drain();
    }
  }

  tick(): void {
    if (this.stopping) return;
    const now = this.now();
    const cap = this.deps.maxPerTick ?? Infinity;
    let started = 0;
    for (const [id, entry] of this.plan) {
      if (entry.at > now || this.queued.has(id) || this.inFlight.has(id)) continue;
      if (started++ >= cap) break; // the rest stay due and run on the next tick
      // Fixed-rate planning; if we fell far behind, resume from now instead of bursting.
      const next = entry.at + entry.intervalMs;
      entry.at = next > now ? next : now + entry.intervalMs;
      this.queued.add(id);
      this.queue.push(id);
    }
    if (this.queue.length > this.deps.concurrency * 4) {
      this.deps.log.warn({ queued: this.queue.length }, 'check queue is backing up; consider raising CHECK_CONCURRENCY');
    }
    this.drain();
  }

  private drain(): void {
    while (!this.stopping && this.inFlight.size < this.deps.concurrency && this.queue.length > 0) {
      const id = this.queue.shift() as number;
      this.queued.delete(id);
      if (this.inFlight.has(id)) continue;
      void this.run(id);
    }
  }

  private run(monitorId: number): Promise<RecordedCheck | null> {
    const task = (async () => {
      const monitor = this.deps.store.getMonitor(monitorId);
      if (!monitor || monitor.isPaused) return null;
      const outcome = await this.deps.runCheck(monitor);
      const result = this.deps.store.recordCheck(monitorId, outcome, this.now());
      if (result) this.deps.onResult(result);
      return result;
    })()
      .catch((err: unknown) => {
        this.deps.log.error({ err, monitorId }, 'check failed to run');
        return null;
      })
      .finally(() => {
        this.inFlight.delete(monitorId);
        this.drain();
      });
    this.inFlight.set(monitorId, task);
    return task;
  }

  /** Stops scheduling and waits for in-flight checks to finish. */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.queue.length = 0;
    this.queued.clear();
    await Promise.allSettled([...this.inFlight.values()]);
  }
}

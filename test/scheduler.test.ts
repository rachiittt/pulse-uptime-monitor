import { afterEach, describe, expect, it } from 'vitest';
import type { CheckOutcome } from '../server/checker.js';
import { openDatabase } from '../server/db.js';
import { Scheduler } from '../server/scheduler.js';
import { Store, type MonitorInput } from '../server/store.js';
import { outcome, silentLog } from './helpers.js';

const base: MonitorInput = {
  name: 'm',
  url: 'https://example.com',
  method: 'GET',
  intervalSec: 60,
  timeoutMs: 5000,
  expectedStatus: '200-399',
  keyword: null,
  failureThreshold: 2,
  isPublic: true,
};

function deferred() {
  let resolve!: (v: CheckOutcome) => void;
  const promise = new Promise<CheckOutcome>((r) => (resolve = r));
  return { promise, resolve };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('Scheduler', () => {
  let scheduler: Scheduler | null = null;
  afterEach(async () => {
    await scheduler?.stop();
    scheduler = null;
  });

  it('never runs more than `concurrency` checks at once and drains the queue', async () => {
    const store = new Store(openDatabase(':memory:'));
    for (let i = 0; i < 6; i++) store.createMonitor({ ...base, name: `m${i}` });
    let now = 1_000_000;
    let running = 0;
    let peak = 0;
    const pending: Array<ReturnType<typeof deferred>> = [];
    scheduler = new Scheduler({
      store,
      log: silentLog,
      concurrency: 2,
      tickMs: 60_000, // ticks driven manually
      now: () => now,
      onResult: () => undefined,
      runCheck: async () => {
        running++;
        peak = Math.max(peak, running);
        const d = deferred();
        pending.push(d);
        const r = await d.promise;
        running--;
        return r;
      },
    });
    scheduler.start();
    now += 20_000; // past any startup jitter
    scheduler.tick();
    await flush();
    expect(scheduler.stats).toMatchObject({ running: 2, queued: 4 });

    while (pending.length) {
      pending.shift()!.resolve(outcome(true));
      await flush();
      await flush();
    }
    expect(peak).toBe(2);
    expect(store.db.prepare('SELECT COUNT(*) FROM checks').pluck().get()).toBe(6);
  });

  it('does not overlap checks of the same monitor and keeps a fixed rate', async () => {
    const store = new Store(openDatabase(':memory:'));
    const m = store.createMonitor(base);
    let now = 1_000_000;
    let calls = 0;
    const d = deferred();
    scheduler = new Scheduler({
      store,
      log: silentLog,
      concurrency: 5,
      tickMs: 60_000,
      now: () => now,
      onResult: () => undefined,
      runCheck: () => {
        calls++;
        return d.promise;
      },
    });
    scheduler.schedule(m);
    scheduler.tick();
    await flush();
    expect(calls).toBe(1);

    now += 120_000; // two intervals pass while the first check hangs
    scheduler.tick();
    await flush();
    expect(calls).toBe(1);
    expect(await scheduler.checkNow(m.id)).toBeNull(); // "Check now" refuses while running

    d.resolve(outcome(true));
    await flush();
    await flush();
    scheduler.tick();
    await flush();
    expect(calls).toBe(2);
  });

  it('skips paused monitors and forgets removed ones', async () => {
    const store = new Store(openDatabase(':memory:'));
    const a = store.createMonitor(base);
    const b = store.updateMonitor(store.createMonitor({ ...base, name: 'b' }).id, { isPaused: true })!;
    const seen: number[] = [];
    scheduler = new Scheduler({
      store,
      log: silentLog,
      concurrency: 5,
      tickMs: 60_000,
      onResult: (r) => seen.push(r.monitor.id),
      runCheck: async () => outcome(true),
    });
    scheduler.schedule(a);
    scheduler.schedule(b);
    expect(scheduler.stats.scheduled).toBe(1);
    scheduler.remove(a.id);
    scheduler.tick();
    await flush();
    expect(seen).toEqual([]);
  });

  it('alarm mode: no timer, exact wake-up times, a per-tick cap and settle()', async () => {
    const store = new Store(openDatabase(':memory:'));
    let now = 1_000_000;
    const ids = [0, 1, 2].map((i) => store.createMonitor({ ...base, name: `m${i}` }).id);
    // m0 was checked 30 s ago, so it is due in 30 s; the others have never run and are due now.
    store.recordCheck(ids[0]!, outcome(true), now - 30_000);
    let calls = 0;
    scheduler = new Scheduler({
      store,
      log: silentLog,
      concurrency: 5,
      autoTick: false,
      startupJitter: false,
      maxPerTick: 1,
      now: () => now,
      onResult: () => undefined,
      runCheck: async () => {
        calls++;
        return outcome(true);
      },
    });
    scheduler.start();
    expect(scheduler.nextDueAt()).toBe(now); // never-checked monitors are due immediately, without jitter

    scheduler.tick(); // the cap lets only one start
    await scheduler.settle();
    expect(calls).toBe(1);
    expect(scheduler.nextDueAt()).toBe(now); // the other overdue one waits for the next alarm

    scheduler.tick();
    await scheduler.settle();
    expect(calls).toBe(2);
    expect(scheduler.nextDueAt()).toBe(now + 30_000); // m0, exactly on its fixed-rate schedule

    now += 30_000;
    scheduler.tick();
    await scheduler.settle();
    expect(calls).toBe(3);
    expect(scheduler.nextDueAt()).toBe(now + 30_000); // the next of the two fresh monitors
  });

  it('checkNow records a result and reports it', async () => {
    const store = new Store(openDatabase(':memory:'));
    const m = store.createMonitor({ ...base, failureThreshold: 1 });
    const results: string[] = [];
    scheduler = new Scheduler({
      store,
      log: silentLog,
      concurrency: 1,
      onResult: (r) => results.push(r.transition?.kind ?? 'none'),
      runCheck: async () => outcome(false, { error: 'boom' }),
    });
    const r = await scheduler.checkNow(m.id);
    expect(r?.monitor.status).toBe('down');
    expect(results).toEqual(['opened']);
  });
});

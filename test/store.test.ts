import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../server/db.js';
import { migrate, MIGRATIONS } from '../server/schema.js';
import { toPositional } from '../server/sql.js';
import { maskUrl, percentile, Store, type MonitorInput } from '../server/store.js';
import { outcome } from './helpers.js';

const input: MonitorInput = {
  name: 'API',
  url: 'https://api.example.com/health',
  method: 'GET',
  intervalSec: 60,
  timeoutMs: 5000,
  expectedStatus: '200-399',
  keyword: null,
  failureThreshold: 2,
  isPublic: true,
};

const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);
const MIN = 60_000;

describe('Store', () => {
  let store: Store;
  beforeEach(() => {
    store = new Store(openDatabase(':memory:'));
  });

  it('opens an incident dated to the first failure of the streak, then resolves it', () => {
    const m = store.createMonitor(input, T0);
    store.recordCheck(m.id, outcome(true), T0);
    const first = store.recordCheck(m.id, outcome(false, { error: 'HTTP 502' }), T0 + MIN);
    expect(first?.transition).toBeNull();
    expect(first?.monitor.status).toBe('up');

    const second = store.recordCheck(m.id, outcome(false, { error: 'HTTP 502' }), T0 + 2 * MIN);
    expect(second?.transition?.kind).toBe('opened');
    expect(second?.monitor.status).toBe('down');
    expect(second?.transition?.incident).toMatchObject({ startedAt: T0 + MIN, resolvedAt: null, cause: 'HTTP 502', monitorName: 'API' });

    // further failures don't open another incident
    expect(store.recordCheck(m.id, outcome(false), T0 + 3 * MIN)?.transition).toBeNull();
    expect(store.listIncidents({ openOnly: true, limit: 10 })).toHaveLength(1);

    const recovered = store.recordCheck(m.id, outcome(true), T0 + 4 * MIN);
    expect(recovered?.transition?.kind).toBe('resolved');
    expect(recovered?.transition?.incident.resolvedAt).toBe(T0 + 4 * MIN);
    expect(store.listIncidents({ openOnly: true, limit: 10 })).toHaveLength(0);
  });

  it('the database itself refuses a second open incident for a monitor', () => {
    const m = store.createMonitor(input, T0);
    store.db.prepare('INSERT INTO incidents (monitor_id, started_at, cause) VALUES (?, ?, ?)').run(m.id, T0, 'a');
    expect(() => store.db.prepare('INSERT INTO incidents (monitor_id, started_at, cause) VALUES (?, ?, ?)').run(m.id, T0, 'b')).toThrow(/UNIQUE/);
  });

  it('ignores results for paused or deleted monitors', () => {
    const m = store.createMonitor(input, T0);
    store.updateMonitor(m.id, { isPaused: true });
    expect(store.recordCheck(m.id, outcome(false), T0)).toBeNull();
    store.deleteMonitor(m.id);
    expect(store.recordCheck(m.id, outcome(true), T0)).toBeNull();
    expect(store.db.prepare('SELECT COUNT(*) FROM checks').pluck().get()).toBe(0);
  });

  it('patches only provided fields and reports paused status', () => {
    const m = store.createMonitor(input, T0);
    const u = store.updateMonitor(m.id, { name: 'Renamed', isPaused: true });
    expect(u).toMatchObject({ name: 'Renamed', url: input.url, intervalSec: 60, isPaused: true, status: 'paused' });
    expect(store.updateMonitor(9999, { name: 'x' })).toBeNull();
  });

  it('keeps the last known certificate expiry when a check has none', () => {
    const m = store.createMonitor(input, T0);
    store.recordCheck(m.id, outcome(true, { certExpiresAt: T0 + 90 * 86_400_000 }), T0);
    const r = store.recordCheck(m.id, outcome(false), T0 + MIN);
    expect(r?.monitor.sslExpiresAt).toBe(T0 + 90 * 86_400_000);
  });

  it('computes uptime, latency percentiles and daily bars', () => {
    const m = store.createMonitor(input, T0);
    for (let i = 0; i < 10; i++) store.recordCheck(m.id, outcome(i !== 3, { latencyMs: (i + 1) * 10 }), T0 + i * MIN);
    expect(store.uptime(m.id, T0)).toBeCloseTo(0.9);
    const lat = store.latencyStats(m.id, T0);
    // 9 successful latencies (the failed 40ms check is excluded): nearest-rank p50 is the 5th value.
    expect(lat).toEqual({ p50: 60, p95: 100, avg: 57 });

    const bars = store.dailyBars(3, T0 + 10 * MIN, [m.id]).get(m.id) ?? [];
    expect(bars.map((b) => b.day)).toEqual(['2026-12-18', '2026-12-19', '2026-12-20']);
    expect(bars[2]).toMatchObject({ total: 10, ok: 9 });
    expect(bars[0]).toMatchObject({ total: 0, uptime: null });
  });

  it('buckets latency into a fixed series including empty buckets', () => {
    const m = store.createMonitor(input, T0);
    store.recordCheck(m.id, outcome(true, { latencyMs: 100 }), T0 + 1);
    store.recordCheck(m.id, outcome(true, { latencyMs: 300 }), T0 + 2);
    store.recordCheck(m.id, outcome(false), T0 + 3 * MIN);
    const series = store.latencySeries(m.id, T0, T0 + 4 * MIN, 4);
    expect(series).toHaveLength(4);
    expect(series[0]).toMatchObject({ avg: 200, max: 300, total: 2, failures: 0 });
    expect(series[1]).toMatchObject({ avg: null, total: 0 });
    expect(series[3]).toMatchObject({ avg: null, total: 1, failures: 1 });
  });

  it('reserves each alert delivery at most once (idempotency)', () => {
    const m = store.createMonitor(input, T0);
    const ch = store.createChannel({ name: 'ops', kind: 'webhook', url: 'https://hooks.example.com/abc' });
    store.recordCheck(m.id, outcome(false), T0);
    const inc = store.recordCheck(m.id, outcome(false), T0 + MIN)?.transition?.incident;
    expect(inc).toBeDefined();
    expect(store.reserveDelivery(ch.id, inc!.id, 'opened')).not.toBeNull();
    expect(store.reserveDelivery(ch.id, inc!.id, 'opened')).toBeNull();
    expect(store.reserveDelivery(ch.id, inc!.id, 'resolved')).not.toBeNull();
  });

  it('prunes old checks in batches', () => {
    const m = store.createMonitor(input, T0);
    for (let i = 0; i < 25; i++) store.recordCheck(m.id, outcome(true), T0 + i);
    expect(store.pruneChecks(T0 + 20, 7)).toBe(20);
    expect(store.listChecks(m.id, 100)).toHaveLength(5);
  });

  it('deleting a monitor cascades to checks and incidents', () => {
    const m = store.createMonitor({ ...input, failureThreshold: 1 }, T0);
    store.recordCheck(m.id, outcome(false), T0);
    store.deleteMonitor(m.id);
    expect(store.db.prepare('SELECT COUNT(*) FROM checks').pluck().get()).toBe(0);
    expect(store.db.prepare('SELECT COUNT(*) FROM incidents').pluck().get()).toBe(0);
  });

  it('uptime from rollups is exact when the window starts mid-hour', () => {
    const m = store.createMonitor(input, T0);
    // 3 hours of checks every 10 minutes; one failure in the partial first hour, one later.
    for (let i = 0; i < 18; i++) store.recordCheck(m.id, outcome(i !== 1 && i !== 10), T0 + i * 10 * MIN);
    const since = T0 + 25 * MIN; // inside the first hour: excludes checks 0-2 (incl. the first failure)
    const raw = store.db
      .prepare('SELECT AVG(ok) FROM checks WHERE monitor_id = ? AND checked_at >= ?')
      .pluck()
      .get(m.id, since) as number;
    expect(store.uptime(m.id, since)).toBeCloseTo(raw, 12);
    expect(store.uptime(m.id, since)).toBeCloseTo(14 / 15, 12);
    expect(store.uptimeByMonitor(since).get(m.id)).toBeCloseTo(14 / 15, 12);
    expect(store.uptime(m.id, T0 + 10 * 60 * MIN)).toBeNull(); // no data yet
  });

  it('keeps uptime history after raw checks are pruned', () => {
    const m = store.createMonitor(input, T0);
    for (let i = 0; i < 10; i++) store.recordCheck(m.id, outcome(i !== 0), T0 + i * MIN);
    store.pruneChecks(T0 + 60 * MIN);
    expect(store.listChecks(m.id, 100)).toHaveLength(0);
    expect(store.uptime(m.id, T0)).toBeCloseTo(0.9);
    expect(store.dailyBars(1, T0, [m.id]).get(m.id)?.[0]).toMatchObject({ total: 10, ok: 9 });
    expect(store.pruneRollups(T0 + 2 * 60 * MIN, T0)).toBe(1); // the hourly row goes, the daily row stays
    expect(store.dailyBars(1, T0, [m.id]).get(m.id)?.[0]).toMatchObject({ total: 10, ok: 9 });
  });

  it('dashboard queries walk the per-monitor index instead of scanning all checks', () => {
    store.createMonitor(input, T0);
    const plan = (sql: string, ...params: unknown[]) =>
      (store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>).map((r) => r.detail).join(' | ');
    const uptime = plan(
      `SELECT monitor_id, COUNT(*) FROM checks WHERE monitor_id IN (SELECT id FROM monitors) AND checked_at >= ? AND checked_at < ? GROUP BY monitor_id`,
      0,
      1,
    );
    expect(uptime).toContain('idx_checks_monitor_time');
    expect(uptime).not.toMatch(/SCAN checks(?! USING)/);
    const rollup = plan('SELECT SUM(total) FROM checks_hourly WHERE monitor_id IN (SELECT id FROM monitors) AND hour >= ?', 0);
    expect(rollup).toMatch(/SEARCH checks_hourly USING PRIMARY KEY/);
  });

  it('schema constraints reject invalid rows even if the API is bypassed', () => {
    expect(() => store.createMonitor({ ...input, intervalSec: 1 })).toThrow(/CHECK/);
    expect(() => store.createMonitor({ ...input, name: '' })).toThrow(/CHECK/);
  });
});

describe('migrations', () => {
  it('v2 backfills rollups from checks recorded before it existed', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    // A database as v0.1 left it: only migration 1 applied.
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)');
    db.exec(MIGRATIONS[0]!.sql);
    db.prepare('INSERT INTO schema_migrations VALUES (1, 0)').run();
    db.prepare(`INSERT INTO monitors (id, name, url, interval_sec, timeout_ms, created_at) VALUES (1, 'a', 'https://a.test', 60, 5000, 0)`).run();
    const insert = db.prepare('INSERT INTO checks (monitor_id, checked_at, ok) VALUES (1, ?, ?)');
    for (let i = 0; i < 6; i++) insert.run(T0 + i * 20 * MIN, i === 0 ? 0 : 1); // spans two hours

    migrate(db);
    const store = new Store(db);
    expect(db.prepare('SELECT total, ok FROM checks_hourly ORDER BY hour').all()).toEqual([
      { total: 3, ok: 2 },
      { total: 3, ok: 3 },
    ]);
    expect(store.uptime(1, T0)).toBeCloseTo(5 / 6);
    expect(store.dailyBars(1, T0, [1]).get(1)?.[0]).toMatchObject({ total: 6, ok: 5 });
    migrate(db); // idempotent
    expect(db.prepare('SELECT COUNT(*) FROM schema_migrations').pluck().get()).toBe(MIGRATIONS.length);
  });
});

describe('helpers', () => {
  it('nearest-rank percentile', () => {
    expect(percentile([], 50)).toBe(0);
    expect(percentile([5], 95)).toBe(5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50)).toBe(5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10);
  });

  it('converts named SQL parameters to positional ones for ?-only drivers', () => {
    expect(toPositional('SELECT * FROM t WHERE a = @a AND b > @b OR a = @a', [{ a: 1, b: 2, unused: 3 }])).toEqual({
      sql: 'SELECT * FROM t WHERE a = ? AND b > ? OR a = ?',
      values: [1, 2, 1],
    });
    expect(toPositional('SELECT ?', [5])).toEqual({ sql: 'SELECT ?', values: [5] });
    expect(toPositional('SELECT ?', [null])).toEqual({ sql: 'SELECT ?', values: [null] });
    expect(() => toPositional('SELECT @missing', [{}])).toThrow(/@missing/);
  });

  it('masks webhook secrets', () => {
    const masked = maskUrl('https://discord.com/api/webhooks/123/SECRET-TOKEN-wxyz');
    expect(masked).toBe('discord.com/…wxyz');
    expect(masked).not.toContain('SECRET');
  });
});

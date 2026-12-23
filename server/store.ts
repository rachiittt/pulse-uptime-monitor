import type {
  AlertChannel,
  AlertDelivery,
  ChannelKind,
  Check,
  DailyBar,
  HealthStatus,
  HttpMethod,
  Incident,
  LatencyBucket,
  LatencyStats,
  Monitor,
} from '../shared/types.js';
import { utcDay } from '../shared/format.js';
import type { CheckOutcome } from './checker.js';
import type { DB } from './db.js';
import { nextHealth } from './health.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export interface MonitorInput {
  name: string;
  url: string;
  method: HttpMethod;
  intervalSec: number;
  timeoutMs: number;
  expectedStatus: string;
  keyword: string | null;
  failureThreshold: number;
  isPublic: boolean;
}

export type MonitorPatch = Partial<MonitorInput> & { isPaused?: boolean };

export interface RecordedCheck {
  monitor: Monitor;
  check: Check;
  transition: { kind: 'opened' | 'resolved'; incident: Incident } | null;
}

export interface ChannelWithSecret extends AlertChannel {
  url: string;
}

interface MonitorRow {
  id: number;
  name: string;
  url: string;
  method: HttpMethod;
  interval_sec: number;
  timeout_ms: number;
  expected_status: string;
  keyword: string | null;
  failure_threshold: number;
  is_public: number;
  is_paused: number;
  status: HealthStatus;
  consecutive_failures: number;
  last_checked_at: number | null;
  last_latency_ms: number | null;
  last_error: string | null;
  ssl_expires_at: number | null;
  created_at: number;
}

interface CheckRow {
  id: number;
  monitor_id: number;
  checked_at: number;
  ok: number;
  status_code: number | null;
  latency_ms: number | null;
  error: string | null;
}

interface IncidentRow {
  id: number;
  monitor_id: number;
  monitor_name: string;
  started_at: number;
  resolved_at: number | null;
  cause: string;
}

interface ChannelRow {
  id: number;
  name: string;
  kind: ChannelKind;
  url: string;
  enabled: number;
  created_at: number;
}

const toMonitor = (r: MonitorRow): Monitor => ({
  id: r.id,
  name: r.name,
  url: r.url,
  method: r.method,
  intervalSec: r.interval_sec,
  timeoutMs: r.timeout_ms,
  expectedStatus: r.expected_status,
  keyword: r.keyword,
  failureThreshold: r.failure_threshold,
  isPublic: r.is_public === 1,
  isPaused: r.is_paused === 1,
  status: r.is_paused === 1 ? 'paused' : r.status,
  consecutiveFailures: r.consecutive_failures,
  lastCheckedAt: r.last_checked_at,
  lastLatencyMs: r.last_latency_ms,
  lastError: r.last_error,
  sslExpiresAt: r.ssl_expires_at,
  createdAt: r.created_at,
});

const toCheck = (r: CheckRow): Check => ({
  id: r.id,
  monitorId: r.monitor_id,
  checkedAt: r.checked_at,
  ok: r.ok === 1,
  statusCode: r.status_code,
  latencyMs: r.latency_ms,
  error: r.error,
});

const toIncident = (r: IncidentRow): Incident => ({
  id: r.id,
  monitorId: r.monitor_id,
  monitorName: r.monitor_name,
  startedAt: r.started_at,
  resolvedAt: r.resolved_at,
  cause: r.cause,
});

export function maskUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const tail = raw.length > 4 ? raw.slice(-4) : '';
    return `${u.host}/…${tail}`;
  } catch {
    return '…';
  }
}

const toChannel = (r: ChannelRow): ChannelWithSecret => ({
  id: r.id,
  name: r.name,
  kind: r.kind,
  url: r.url,
  urlPreview: maskUrl(r.url),
  enabled: r.enabled === 1,
  createdAt: r.created_at,
});

export function publicChannel(c: ChannelWithSecret): AlertChannel {
  const { url: _url, ...rest } = c;
  return rest;
}

/** Nearest-rank percentile of an ascending-sorted array. */
export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))] ?? 0;
}

// Whitelisted column names for dynamic UPDATEs — never interpolate user input.
const PATCH_COLUMNS: Record<keyof MonitorPatch, string> = {
  name: 'name',
  url: 'url',
  method: 'method',
  intervalSec: 'interval_sec',
  timeoutMs: 'timeout_ms',
  expectedStatus: 'expected_status',
  keyword: 'keyword',
  failureThreshold: 'failure_threshold',
  isPublic: 'is_public',
  isPaused: 'is_paused',
};

const INCIDENT_SELECT = `
  SELECT i.id, i.monitor_id, m.name AS monitor_name, i.started_at, i.resolved_at, i.cause
  FROM incidents i JOIN monitors m ON m.id = i.monitor_id`;

export class Store {
  constructor(readonly db: DB) {}

  // ---------- monitors ----------

  listMonitors(): Monitor[] {
    const rows = this.db.prepare('SELECT * FROM monitors ORDER BY name COLLATE NOCASE, id').all() as MonitorRow[];
    return rows.map(toMonitor);
  }

  getMonitor(id: number): Monitor | null {
    const row = this.db.prepare('SELECT * FROM monitors WHERE id = ?').get(id) as MonitorRow | undefined;
    return row ? toMonitor(row) : null;
  }

  countMonitors(): number {
    return this.db.prepare('SELECT COUNT(*) FROM monitors').pluck().get() as number;
  }

  createMonitor(input: MonitorInput, now = Date.now()): Monitor {
    const row = this.db
      .prepare(
        `INSERT INTO monitors (name, url, method, interval_sec, timeout_ms, expected_status, keyword,
                               failure_threshold, is_public, created_at)
         VALUES (@name, @url, @method, @intervalSec, @timeoutMs, @expectedStatus, @keyword,
                 @failureThreshold, @isPublic, @now)
         RETURNING *`,
      )
      .get({ ...input, isPublic: input.isPublic ? 1 : 0, now }) as MonitorRow;
    return toMonitor(row);
  }

  updateMonitor(id: number, patch: MonitorPatch): Monitor | null {
    const sets: string[] = [];
    const params: Record<string, unknown> = { id };
    for (const [key, column] of Object.entries(PATCH_COLUMNS) as Array<[keyof MonitorPatch, string]>) {
      const value = patch[key];
      if (value === undefined) continue;
      sets.push(`${column} = @${key}`);
      params[key] = typeof value === 'boolean' ? (value ? 1 : 0) : value;
    }
    if (patch.url !== undefined) sets.push('ssl_expires_at = NULL');
    if (sets.length === 0) return this.getMonitor(id);
    const row = this.db
      .prepare(`UPDATE monitors SET ${sets.join(', ')} WHERE id = @id RETURNING *`)
      .get(params) as MonitorRow | undefined;
    return row ? toMonitor(row) : null;
  }

  deleteMonitor(id: number): boolean {
    return this.db.prepare('DELETE FROM monitors WHERE id = ?').run(id).changes > 0;
  }

  /**
   * Stores a check result and applies the incident state machine atomically:
   * the check row, the monitor's health and the incident all change together
   * or not at all.
   */
  recordCheck(monitorId: number, outcome: CheckOutcome, now = Date.now()): RecordedCheck | null {
    return this.db.transaction((): RecordedCheck | null => {
      const row = this.db.prepare('SELECT * FROM monitors WHERE id = ?').get(monitorId) as MonitorRow | undefined;
      if (!row || row.is_paused === 1) return null; // deleted or paused while the probe was in flight

      const { state, transition } = nextHealth(
        { status: row.status, consecutiveFailures: row.consecutive_failures },
        outcome.ok,
        row.failure_threshold,
      );

      const checkRow = this.db
        .prepare(
          `INSERT INTO checks (monitor_id, checked_at, ok, status_code, latency_ms, error)
           VALUES (?, ?, ?, ?, ?, ?) RETURNING *`,
        )
        .get(monitorId, now, outcome.ok ? 1 : 0, outcome.statusCode, outcome.latencyMs, outcome.error) as CheckRow;

      // Keep the hourly and daily totals in step with the raw row (same transaction).
      const ok = outcome.ok ? 1 : 0;
      this.db
        .prepare(
          `INSERT INTO checks_hourly (monitor_id, hour, total, ok) VALUES (?, ?, 1, ?)
           ON CONFLICT (monitor_id, hour) DO UPDATE SET total = total + 1, ok = ok + excluded.ok`,
        )
        .run(monitorId, Math.floor(now / HOUR_MS), ok);
      this.db
        .prepare(
          `INSERT INTO checks_daily (monitor_id, day, total, ok) VALUES (?, ?, 1, ?)
           ON CONFLICT (monitor_id, day) DO UPDATE SET total = total + 1, ok = ok + excluded.ok`,
        )
        .run(monitorId, Math.floor(now / DAY_MS), ok);

      const updated = this.db
        .prepare(
          `UPDATE monitors SET status = ?, consecutive_failures = ?, last_checked_at = ?, last_latency_ms = ?,
                               last_error = ?, ssl_expires_at = COALESCE(?, ssl_expires_at)
           WHERE id = ? RETURNING *`,
        )
        .get(
          state.status,
          state.consecutiveFailures,
          now,
          outcome.latencyMs,
          outcome.error,
          outcome.certExpiresAt,
          monitorId,
        ) as MonitorRow;

      let result: RecordedCheck['transition'] = null;
      if (transition === 'opened') {
        const open = this.openIncidentId(monitorId);
        if (open === null) {
          // Downtime started at the first failure of the streak, not when we confirmed it.
          const firstFailureAt =
            (this.db
              .prepare('SELECT checked_at FROM checks WHERE monitor_id = ? ORDER BY checked_at DESC, id DESC LIMIT 1 OFFSET ?')
              .pluck()
              .get(monitorId, state.consecutiveFailures - 1) as number | undefined) ?? now;
          const id = this.db
            .prepare('INSERT INTO incidents (monitor_id, started_at, cause) VALUES (?, ?, ?) RETURNING id')
            .pluck()
            .get(monitorId, firstFailureAt, outcome.error ?? 'Check failed') as number;
          result = { kind: 'opened', incident: this.getIncident(id) as Incident };
        }
      } else if (transition === 'resolved') {
        const id = this.db
          .prepare('UPDATE incidents SET resolved_at = ? WHERE monitor_id = ? AND resolved_at IS NULL RETURNING id')
          .pluck()
          .get(now, monitorId) as number | undefined;
        if (id !== undefined) result = { kind: 'resolved', incident: this.getIncident(id) as Incident };
      }

      return { monitor: toMonitor(updated), check: toCheck(checkRow), transition: result };
    })();
  }

  // ---------- checks & stats ----------

  listChecks(monitorId: number, limit: number): Check[] {
    const rows = this.db
      .prepare('SELECT * FROM checks WHERE monitor_id = ? ORDER BY checked_at DESC, id DESC LIMIT ?')
      .all(monitorId, limit) as CheckRow[];
    return rows.map(toCheck);
  }

  /**
   * Fraction of successful checks since `since`, exact to the millisecond:
   * whole hours come from the hourly rollup and only the partial first hour
   * is read from raw checks, so this costs ~24 rows per day of window instead
   * of one row per check.
   */
  uptime(monitorId: number, since: number): number | null {
    return this.uptimeByMonitor(since, [monitorId]).get(monitorId) ?? null;
  }

  /** Uptime per monitor since `since` (all monitors unless `monitorIds` is given). */
  uptimeByMonitor(since: number, monitorIds?: number[]): Map<number, number> {
    const firstFullHour = Math.ceil(since / HOUR_MS);
    // `monitor_id IN (...)` lets SQLite walk the (monitor_id, time) indexes per
    // monitor instead of scanning the whole table.
    const filter = monitorIds ? `IN (${monitorIds.map(() => '?').join(',') || 'NULL'})` : 'IN (SELECT id FROM monitors)';
    const ids = monitorIds ?? [];
    const rows = this.db
      .prepare(
        `SELECT monitor_id, SUM(total) AS total, SUM(ok) AS ok FROM (
           SELECT monitor_id, COUNT(*) AS total, SUM(ok) AS ok FROM checks
           WHERE monitor_id ${filter} AND checked_at >= ? AND checked_at < ?
           GROUP BY monitor_id
           UNION ALL
           SELECT monitor_id, SUM(total), SUM(ok) FROM checks_hourly
           WHERE monitor_id ${filter} AND hour >= ?
           GROUP BY monitor_id
         ) GROUP BY monitor_id`,
      )
      .all(...ids, since, firstFullHour * HOUR_MS, ...ids, firstFullHour) as Array<{ monitor_id: number; total: number; ok: number }>;
    return new Map(rows.filter((r) => r.total > 0).map((r) => [r.monitor_id, r.ok / r.total]));
  }

  recentResults(monitorId: number, limit: number): Array<{ ok: boolean; latencyMs: number | null }> {
    const rows = this.db
      .prepare('SELECT ok, latency_ms FROM checks WHERE monitor_id = ? ORDER BY checked_at DESC, id DESC LIMIT ?')
      .all(monitorId, limit) as Array<{ ok: number; latency_ms: number | null }>;
    return rows.reverse().map((r) => ({ ok: r.ok === 1, latencyMs: r.latency_ms }));
  }

  latencyStats(monitorId: number, since: number): LatencyStats | null {
    const values = this.db
      .prepare(
        `SELECT latency_ms FROM checks
         WHERE monitor_id = ? AND checked_at >= ? AND ok = 1 AND latency_ms IS NOT NULL
         ORDER BY latency_ms`,
      )
      .pluck()
      .all(monitorId, since) as number[];
    if (values.length === 0) return null;
    const avg = values.reduce((a, b) => a + b, 0) / values.length;
    return { p50: percentile(values, 50), p95: percentile(values, 95), avg: Math.round(avg) };
  }

  /** Fixed-width time buckets from `since` to `now`; empty buckets are included. */
  latencySeries(monitorId: number, since: number, now: number, buckets: number): LatencyBucket[] {
    const width = Math.max(1, Math.ceil((now - since) / buckets));
    const rows = this.db
      .prepare(
        // better-sqlite3 binds JS numbers as REAL, so force integer bucket indexes.
        `SELECT CAST((checked_at - @since) / @width AS INTEGER) AS b,
                AVG(CASE WHEN ok = 1 THEN latency_ms END) AS avg,
                MAX(CASE WHEN ok = 1 THEN latency_ms END) AS max,
                COUNT(*) AS total,
                SUM(1 - ok) AS failures
         FROM checks WHERE monitor_id = @monitorId AND checked_at >= @since
         GROUP BY b`,
      )
      .all({ monitorId, since, width }) as Array<{ b: number; avg: number | null; max: number | null; total: number; failures: number }>;
    const byBucket = new Map(rows.map((r) => [r.b, r]));
    return Array.from({ length: buckets }, (_, i) => {
      const r = byBucket.get(i);
      return {
        start: since + i * width,
        avg: r?.avg != null ? Math.round(r.avg) : null,
        max: r?.max ?? null,
        total: r?.total ?? 0,
        failures: r?.failures ?? 0,
      };
    });
  }

  /** One bar per UTC day for the last `days` days, for one monitor or all public ones. */
  dailyBars(days: number, now: number, monitorIds: number[]): Map<number, DailyBar[]> {
    const today = Math.floor(now / DAY_MS);
    const firstDay = today - days + 1;
    const result = new Map<number, DailyBar[]>();
    if (monitorIds.length === 0) return result;
    const placeholders = monitorIds.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT monitor_id, day AS d, total, ok FROM checks_daily WHERE monitor_id IN (${placeholders}) AND day >= ?`)
      .all(...monitorIds, firstDay) as Array<{ monitor_id: number; d: number; total: number; ok: number }>;
    const lookup = new Map(rows.map((r) => [`${r.monitor_id}:${r.d}`, r]));
    for (const id of monitorIds) {
      const bars: DailyBar[] = [];
      for (let d = firstDay; d <= today; d++) {
        const r = lookup.get(`${id}:${d}`);
        bars.push({
          day: utcDay(d * DAY_MS),
          total: r?.total ?? 0,
          ok: r?.ok ?? 0,
          uptime: r ? r.ok / r.total : null,
        });
      }
      result.set(id, bars);
    }
    return result;
  }

  /**
   * Removes raw checks older than `before` in small batches so the scheduler
   * is never blocked for long. Rollups are kept, so history survives.
   */
  pruneChecks(before: number, batchSize = 5000): number {
    const ids = this.db.prepare('SELECT id FROM monitors').pluck().all() as number[];
    const stmt = this.db.prepare(
      'DELETE FROM checks WHERE id IN (SELECT id FROM checks WHERE monitor_id = ? AND checked_at < ? LIMIT ?)',
    );
    let total = 0;
    for (const id of ids) {
      for (;;) {
        const { changes } = stmt.run(id, before, batchSize);
        total += changes;
        if (changes < batchSize) break;
      }
    }
    return total;
  }

  /** Drops hourly rollups older than `hoursBefore` and daily ones older than `daysBefore` (epoch ms). */
  pruneRollups(hoursBefore: number, daysBefore: number): number {
    const hourly = this.db.prepare('DELETE FROM checks_hourly WHERE hour < ?').run(Math.floor(hoursBefore / HOUR_MS)).changes;
    const daily = this.db.prepare('DELETE FROM checks_daily WHERE day < ?').run(Math.floor(daysBefore / DAY_MS)).changes;
    return hourly + daily;
  }

  // ---------- incidents ----------

  private openIncidentId(monitorId: number): number | null {
    const id = this.db
      .prepare('SELECT id FROM incidents WHERE monitor_id = ? AND resolved_at IS NULL')
      .pluck()
      .get(monitorId) as number | undefined;
    return id ?? null;
  }

  getIncident(id: number): Incident | null {
    const row = this.db.prepare(`${INCIDENT_SELECT} WHERE i.id = ?`).get(id) as IncidentRow | undefined;
    return row ? toIncident(row) : null;
  }

  listIncidents(opts: { openOnly?: boolean; monitorId?: number; limit: number }): Incident[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.openOnly) where.push('i.resolved_at IS NULL');
    if (opts.monitorId !== undefined) {
      where.push('i.monitor_id = ?');
      params.push(opts.monitorId);
    }
    const sql = `${INCIDENT_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                 ORDER BY i.started_at DESC, i.id DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params, opts.limit) as IncidentRow[];
    return rows.map(toIncident);
  }

  listPublicIncidents(since: number, limit: number): Incident[] {
    const rows = this.db
      .prepare(
        `${INCIDENT_SELECT} WHERE m.is_public = 1 AND (i.started_at >= ? OR i.resolved_at IS NULL)
         ORDER BY i.started_at DESC LIMIT ?`,
      )
      .all(since, limit) as IncidentRow[];
    return rows.map(toIncident);
  }

  // ---------- alert channels & deliveries ----------

  listChannels(): ChannelWithSecret[] {
    return (this.db.prepare('SELECT * FROM alert_channels ORDER BY id').all() as ChannelRow[]).map(toChannel);
  }

  getChannel(id: number): ChannelWithSecret | null {
    const row = this.db.prepare('SELECT * FROM alert_channels WHERE id = ?').get(id) as ChannelRow | undefined;
    return row ? toChannel(row) : null;
  }

  createChannel(input: { name: string; kind: ChannelKind; url: string }, now = Date.now()): ChannelWithSecret {
    const row = this.db
      .prepare('INSERT INTO alert_channels (name, kind, url, created_at) VALUES (?, ?, ?, ?) RETURNING *')
      .get(input.name, input.kind, input.url, now) as ChannelRow;
    return toChannel(row);
  }

  setChannelEnabled(id: number, enabled: boolean): ChannelWithSecret | null {
    const row = this.db
      .prepare('UPDATE alert_channels SET enabled = ? WHERE id = ? RETURNING *')
      .get(enabled ? 1 : 0, id) as ChannelRow | undefined;
    return row ? toChannel(row) : null;
  }

  deleteChannel(id: number): boolean {
    return this.db.prepare('DELETE FROM alert_channels WHERE id = ?').run(id).changes > 0;
  }

  /** Claims the (channel, incident, event) slot. Returns null if already claimed — the idempotency guard. */
  reserveDelivery(channelId: number, incidentId: number, event: 'opened' | 'resolved', now = Date.now()): number | null {
    const id = this.db
      .prepare(
        `INSERT INTO alert_deliveries (channel_id, incident_id, event, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (channel_id, incident_id, event) DO NOTHING RETURNING id`,
      )
      .pluck()
      .get(channelId, incidentId, event, now) as number | undefined;
    return id ?? null;
  }

  finishDelivery(
    id: number,
    result: { status: 'sent' | 'failed'; attempts: number; responseCode: number | null; error: string | null },
  ): void {
    this.db
      .prepare('UPDATE alert_deliveries SET status = ?, attempts = ?, response_code = ?, error = ? WHERE id = ?')
      .run(result.status, result.attempts, result.responseCode, result.error, id);
  }

  listDeliveries(limit: number): AlertDelivery[] {
    const rows = this.db
      .prepare(
        `SELECT d.id, d.channel_id, c.name AS channel_name, d.incident_id, m.name AS monitor_name, d.event,
                d.status, d.attempts, d.response_code, d.error, d.created_at
         FROM alert_deliveries d
         JOIN alert_channels c ON c.id = d.channel_id
         JOIN incidents i ON i.id = d.incident_id
         JOIN monitors m ON m.id = i.monitor_id
         ORDER BY d.created_at DESC, d.id DESC LIMIT ?`,
      )
      .all(limit) as Array<{
      id: number;
      channel_id: number;
      channel_name: string;
      incident_id: number;
      monitor_name: string;
      event: 'opened' | 'resolved';
      status: 'pending' | 'sent' | 'failed';
      attempts: number;
      response_code: number | null;
      error: string | null;
      created_at: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      channelId: r.channel_id,
      channelName: r.channel_name,
      incidentId: r.incident_id,
      monitorName: r.monitor_name,
      event: r.event,
      status: r.status,
      attempts: r.attempts,
      responseCode: r.response_code,
      error: r.error,
      createdAt: r.created_at,
    }));
  }

  // ---------- sessions ----------

  createSession(tokenHash: string, expiresAt: number): void {
    this.db.prepare('INSERT INTO sessions (token_hash, expires_at) VALUES (?, ?)').run(tokenHash, expiresAt);
  }

  isSessionValid(tokenHash: string, now: number): boolean {
    return (
      this.db.prepare('SELECT 1 FROM sessions WHERE token_hash = ? AND expires_at > ?').pluck().get(tokenHash, now) ===
      1
    );
  }

  deleteSession(tokenHash: string): void {
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
  }

  pruneSessions(now: number): number {
    return this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now).changes;
  }
}

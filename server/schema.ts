import type { SqlDatabase } from './sql.js';

/**
 * Append-only list of schema migrations. Never edit an entry that has shipped;
 * add a new one with the next version number.
 */
export const MIGRATIONS: Array<{ version: number; sql: string }> = [
  {
    version: 1,
    sql: `
      CREATE TABLE monitors (
        id                   INTEGER PRIMARY KEY,
        name                 TEXT    NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
        url                  TEXT    NOT NULL CHECK (length(url) BETWEEN 1 AND 2048),
        method               TEXT    NOT NULL DEFAULT 'GET' CHECK (method IN ('GET', 'HEAD')),
        interval_sec         INTEGER NOT NULL CHECK (interval_sec BETWEEN 20 AND 3600),
        timeout_ms           INTEGER NOT NULL CHECK (timeout_ms BETWEEN 1000 AND 30000),
        expected_status      TEXT    NOT NULL DEFAULT '200-399',
        keyword              TEXT    CHECK (keyword IS NULL OR length(keyword) BETWEEN 1 AND 200),
        failure_threshold    INTEGER NOT NULL DEFAULT 2 CHECK (failure_threshold BETWEEN 1 AND 10),
        is_public            INTEGER NOT NULL DEFAULT 1 CHECK (is_public IN (0, 1)),
        is_paused            INTEGER NOT NULL DEFAULT 0 CHECK (is_paused IN (0, 1)),
        status               TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'up', 'down')),
        consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
        last_checked_at      INTEGER,
        last_latency_ms      INTEGER,
        last_error           TEXT,
        ssl_expires_at       INTEGER,
        created_at           INTEGER NOT NULL
      );

      CREATE TABLE checks (
        id          INTEGER PRIMARY KEY,
        monitor_id  INTEGER NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
        checked_at  INTEGER NOT NULL,
        ok          INTEGER NOT NULL CHECK (ok IN (0, 1)),
        status_code INTEGER,
        latency_ms  INTEGER CHECK (latency_ms IS NULL OR latency_ms >= 0),
        error       TEXT
      );
      CREATE INDEX idx_checks_monitor_time ON checks (monitor_id, checked_at);
      CREATE INDEX idx_checks_time ON checks (checked_at);

      CREATE TABLE incidents (
        id          INTEGER PRIMARY KEY,
        monitor_id  INTEGER NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
        started_at  INTEGER NOT NULL,
        resolved_at INTEGER,
        cause       TEXT    NOT NULL,
        CHECK (resolved_at IS NULL OR resolved_at >= started_at)
      );
      -- At most one open incident per monitor, enforced by the database.
      CREATE UNIQUE INDEX uq_incidents_one_open ON incidents (monitor_id) WHERE resolved_at IS NULL;
      CREATE INDEX idx_incidents_monitor_time ON incidents (monitor_id, started_at);
      CREATE INDEX idx_incidents_time ON incidents (started_at);

      CREATE TABLE alert_channels (
        id         INTEGER PRIMARY KEY,
        name       TEXT    NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
        kind       TEXT    NOT NULL CHECK (kind IN ('discord', 'slack', 'webhook')),
        url        TEXT    NOT NULL CHECK (length(url) BETWEEN 1 AND 2048),
        enabled    INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        created_at INTEGER NOT NULL
      );

      CREATE TABLE alert_deliveries (
        id            INTEGER PRIMARY KEY,
        channel_id    INTEGER NOT NULL REFERENCES alert_channels(id) ON DELETE CASCADE,
        incident_id   INTEGER NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
        event         TEXT    NOT NULL CHECK (event IN ('opened', 'resolved')),
        status        TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
        attempts      INTEGER NOT NULL DEFAULT 0,
        response_code INTEGER,
        error         TEXT,
        created_at    INTEGER NOT NULL,
        -- Idempotency: each channel is notified at most once per incident event.
        UNIQUE (channel_id, incident_id, event)
      );
      CREATE INDEX idx_deliveries_incident ON alert_deliveries (incident_id);
      CREATE INDEX idx_deliveries_time ON alert_deliveries (created_at);

      CREATE TABLE sessions (
        token_hash TEXT    PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX idx_sessions_expiry ON sessions (expires_at);
    `,
  },
  {
    version: 2,
    // Precomputed per-hour and per-day totals. Uptime and the 90-day bars read
    // these (about 24-90 rows per monitor) instead of scanning raw checks
    // (1,440 a day per monitor at 1-minute checks), which keeps the status
    // page fast at any history size and inside Cloudflare's free read quota.
    // Raw checks can then be kept for days instead of months.
    sql: `
      CREATE TABLE checks_hourly (
        monitor_id INTEGER NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
        hour       INTEGER NOT NULL,
        total      INTEGER NOT NULL CHECK (total >= 1),
        ok         INTEGER NOT NULL CHECK (ok BETWEEN 0 AND total),
        PRIMARY KEY (monitor_id, hour)
      ) WITHOUT ROWID;

      CREATE TABLE checks_daily (
        monitor_id INTEGER NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
        day        INTEGER NOT NULL,
        total      INTEGER NOT NULL CHECK (total >= 1),
        ok         INTEGER NOT NULL CHECK (ok BETWEEN 0 AND total),
        PRIMARY KEY (monitor_id, day)
      ) WITHOUT ROWID;

      INSERT INTO checks_hourly (monitor_id, hour, total, ok)
        SELECT monitor_id, checked_at / 3600000, COUNT(*), SUM(ok) FROM checks GROUP BY 1, 2;
      INSERT INTO checks_daily (monitor_id, day, total, ok)
        SELECT monitor_id, checked_at / 86400000, COUNT(*), SUM(ok) FROM checks GROUP BY 1, 2;

      -- Every query on raw checks now filters by monitor, so the composite
      -- index covers them; one fewer index is one fewer write per check.
      DROP INDEX idx_checks_time;
    `,
  },
];

/** Applies pending migrations, each in its own transaction. Runtime-neutral. */
export function migrate(db: SqlDatabase): void {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)');
  const applied = new Set(db.prepare('SELECT version FROM schema_migrations').pluck().all() as number[]);
  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    db.transaction(() => {
      db.exec(m.sql);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(m.version, Date.now());
    })();
  }
}

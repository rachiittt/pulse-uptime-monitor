import { useCallback, useRef, useState } from 'react';
import type { LiveEvent, Monitor } from '../../../shared/types';
import { api } from '../api';
import { LatencyChart, UptimeBars } from '../components/charts';
import { MonitorForm } from '../components/MonitorForm';
import { ConfirmDialog, EmptyState, ErrorState, Icon, LoadingState, StatusBadge } from '../components/ui';
import { daysUntil, formatDateTime, formatDuration, formatInterval, formatMs, formatUptime, timeAgo } from '../format';
import { useDocumentTitle, useLiveEvents, useNow, useResource } from '../hooks';
import { Link, navigate } from '../router';

export function MonitorDetailPage({ id }: { id: number }) {
  const now = useNow();
  const detail = useResource(() => api.monitor(id), id);
  const monitor = detail.data?.monitor;
  useDocumentTitle(monitor?.name ?? 'Monitor');

  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState<'check' | 'pause' | 'delete' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Live: refetch (debounced) when this monitor reports a new check or incident.
  const { reload } = detail;
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  useLiveEvents(
    useCallback(
      (e: LiveEvent) => {
        const relevant =
          (e.type === 'check' && e.monitor.id === id) ||
          (e.type === 'incident' && e.incident.monitorId === id) ||
          (e.type === 'monitor' && e.monitor.id === id);
        if (e.type === 'monitor-deleted' && e.id === id) navigate('/', { replace: true });
        if (!relevant) return;
        if (pending.current) clearTimeout(pending.current);
        pending.current = setTimeout(reload, 400);
      },
      [id, reload],
    ),
  );

  const run = async (kind: 'check' | 'pause', fn: () => Promise<unknown>) => {
    setBusy(kind);
    setActionError(null);
    try {
      await fn();
      reload();
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const doDelete = async () => {
    setBusy('delete');
    setActionError(null);
    try {
      await api.deleteMonitor(id);
      navigate('/', { replace: true });
    } catch (err) {
      setActionError((err as Error).message);
      setBusy(null);
    }
  };

  if (detail.error && !detail.data) {
    return (
      <div className="page">
        <BackLink />
        <ErrorState error={detail.error} onRetry={detail.reload} />
      </div>
    );
  }
  if (!detail.data || !monitor) {
    return (
      <div className="page">
        <BackLink />
        <LoadingState rows={6} />
      </div>
    );
  }

  const d = detail.data;
  const sslDays = monitor.sslExpiresAt ? daysUntil(monitor.sslExpiresAt, now) : null;

  return (
    <div className="page">
      <BackLink />
      <div className="page-header">
        <div className="title-block">
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <h1>{monitor.name}</h1>
            <StatusBadge status={monitor.status} />
          </div>
          <a className="mono" href={monitor.url} target="_blank" rel="noreferrer noopener">
            {monitor.url} <Icon name="external" size={12} />
          </a>
          <p className="subtle">
            {monitor.method} every {formatInterval(monitor.intervalSec)} · expects {monitor.expectedStatus}
            {monitor.keyword ? ` · must contain “${monitor.keyword}”` : ''} · alerts after {monitor.failureThreshold} failure
            {monitor.failureThreshold > 1 ? 's' : ''} · last checked {timeAgo(monitor.lastCheckedAt, now)}
          </p>
        </div>
        <div className="actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy !== null || monitor.isPaused}
            onClick={() => run('check', () => api.checkNow(id))}
          >
            <Icon name="refresh" /> {busy === 'check' ? 'Checking…' : 'Check now'}
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy !== null}
            onClick={() => run('pause', () => api.updateMonitor(id, { isPaused: !monitor.isPaused }))}
          >
            <Icon name={monitor.isPaused ? 'play' : 'pause'} /> {monitor.isPaused ? 'Resume' : 'Pause'}
          </button>
          <button type="button" className="btn" onClick={() => setEditing(true)} disabled={busy !== null}>
            <Icon name="edit" /> Edit
          </button>
          <button type="button" className="btn btn-danger" onClick={() => setConfirmDelete(true)} disabled={busy !== null}>
            <Icon name="trash" /> Delete
          </button>
        </div>
      </div>

      <div className="stack">
        {actionError && (
          <div className="form-error" role="alert">
            {actionError}
          </div>
        )}
        {monitor.status === 'down' && monitor.lastError && (
          <div className="banner down" role="alert">
            <span className="dot down" style={{ marginTop: 5 }} aria-hidden="true" />
            <div>
              <strong>Down</strong> — {monitor.lastError}
            </div>
          </div>
        )}

        <div className="stats">
          <Stat label="Uptime 24h" value={formatUptime(d.uptime.h24)} />
          <Stat label="Uptime 7d" value={formatUptime(d.uptime.d7)} />
          <Stat label="Uptime 30d" value={formatUptime(d.uptime.d30)} />
          <Stat label="Median response" value={formatMs(d.latency?.p50 ?? null)} hint="p50, last 24h" />
          <Stat label="p95 response" value={formatMs(d.latency?.p95 ?? null)} hint="95% of checks were faster" />
          <Stat
            label="TLS certificate"
            value={sslDays === null ? '—' : sslDays < 0 ? 'Expired' : `${sslDays} days`}
            tone={sslDays === null ? undefined : sslDays < 0 ? 'down' : sslDays < 14 ? 'warn' : undefined}
            hint={monitor.sslExpiresAt ? `expires ${new Date(monitor.sslExpiresAt).toLocaleDateString()}` : monitor.url.startsWith('https') ? 'not checked yet' : 'not HTTPS'}
          />
        </div>

        <section className="card" aria-labelledby="rt-title">
          <div className="card-header">
            <h2 id="rt-title">Response time</h2>
            <span className="card-sub">Last 24 hours · average per 15 min</span>
          </div>
          <div className="card-body">
            {d.latencySeries.some((b) => b.total > 0) ? (
              <LatencyChart buckets={d.latencySeries} />
            ) : (
              <p className="subtle">No checks in the last 24 hours yet.</p>
            )}
          </div>
        </section>

        <section className="card" aria-labelledby="uptime-title">
          <div className="card-header">
            <h2 id="uptime-title">Uptime history</h2>
            <span className="card-sub">One bar per day (UTC)</span>
          </div>
          <div className="card-body">
            <UptimeBars days={d.daily} />
          </div>
        </section>

        <section className="card" aria-labelledby="inc-title">
          <div className="card-header">
            <h2 id="inc-title">Incidents</h2>
          </div>
          {d.incidents.length === 0 ? (
            <EmptyState icon="check" title="No incidents">
              <p>Nothing has gone wrong. When this monitor fails {monitor.failureThreshold} check(s) in a row, an incident appears here.</p>
            </EmptyState>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Started</th>
                    <th className="right">Duration</th>
                    <th>Cause</th>
                    <th>State</th>
                  </tr>
                </thead>
                <tbody>
                  {d.incidents.map((i) => (
                    <tr key={i.id}>
                      <td className="num">{formatDateTime(i.startedAt)}</td>
                      <td className="right num">{formatDuration((i.resolvedAt ?? now) - i.startedAt)}</td>
                      <td>{i.cause}</td>
                      <td>{i.resolvedAt ? <span className="badge up">Resolved</span> : <span className="badge down">Ongoing</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="card" aria-labelledby="checks-title">
          <div className="card-header">
            <h2 id="checks-title">Recent checks</h2>
            <span className="card-sub">Latest {d.recentChecks.length}</span>
          </div>
          {d.recentChecks.length === 0 ? (
            <div className="card-body subtle">No checks yet — they start within one interval, or press “Check now”.</div>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Result</th>
                    <th className="right">HTTP</th>
                    <th className="right">Response</th>
                    <th>Detail</th>
                  </tr>
                </thead>
                <tbody>
                  {d.recentChecks.map((c) => (
                    <tr key={c.id}>
                      <td className="num">{formatDateTime(c.checkedAt)}</td>
                      <td>{c.ok ? <span className="badge up">OK</span> : <span className="badge down">Failed</span>}</td>
                      <td className="right num mono">{c.statusCode ?? '—'}</td>
                      <td className="right num">{formatMs(c.latencyMs)}</td>
                      <td className="muted">{c.error ?? ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      <MonitorForm
        open={editing}
        monitor={monitor}
        onClose={() => setEditing(false)}
        onSaved={(m: Monitor) => {
          setEditing(false);
          detail.setData((prev) => (prev ? { ...prev, monitor: m } : prev));
          reload();
        }}
      />
      <ConfirmDialog
        open={confirmDelete}
        title={`Delete ${monitor.name}?`}
        message="This permanently deletes the monitor with its check history and incidents. This cannot be undone."
        confirmLabel="Delete monitor"
        busy={busy === 'delete'}
        error={confirmDelete ? actionError : null}
        onConfirm={doDelete}
        onClose={() => setConfirmDelete(false)}
      />
    </div>
  );
}

function Stat({ label, value, hint, tone }: { label: string; value: string; hint?: string; tone?: 'up' | 'down' | 'warn' }) {
  return (
    <div className="card stat">
      <div className="stat-label">{label}</div>
      <div className={`stat-value ${tone ?? ''}`}>{value}</div>
      {hint && <div className="stat-hint">{hint}</div>}
    </div>
  );
}

function BackLink() {
  return (
    <Link to="/" className="row muted" style={{ marginBottom: 12, display: 'inline-flex' }}>
      <Icon name="arrow-left" size={14} /> All monitors
    </Link>
  );
}

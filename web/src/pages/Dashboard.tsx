import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Incident, LiveEvent, Monitor, MonitorSummary, Usage } from '../../../shared/types';
import { api } from '../api';
import { Sparkline } from '../components/charts';
import { MonitorForm } from '../components/MonitorForm';
import { EmptyState, ErrorState, Icon, LiveIndicator, LoadingState, StatusBadge, StatusDot } from '../components/ui';
import { daysUntil, formatDuration, formatInterval, formatMs, formatUptime, hostOf, timeAgo } from '../format';
import { useDocumentTitle, useLiveEvents, useNow, useResource, useUsage } from '../hooks';
import { Link, navigate } from '../router';

const SUGGESTIONS = [
  { name: 'GitHub', url: 'https://github.com' },
  { name: 'Wikipedia', url: 'https://www.wikipedia.org' },
  { name: 'Cloudflare DNS', url: 'https://1.1.1.1' },
];

function applyLive(list: MonitorSummary[] | null, e: LiveEvent): MonitorSummary[] | null {
  if (!list) return list;
  switch (e.type) {
    case 'check':
      return list.map((m) =>
        m.id === e.monitor.id
          ? { ...m, ...e.monitor, recent: [...m.recent, { ok: e.check.ok, latencyMs: e.check.latencyMs }].slice(-30) }
          : m,
      );
    case 'monitor': {
      const exists = list.some((m) => m.id === e.monitor.id);
      const merge = (m: MonitorSummary) => ({ ...m, ...e.monitor });
      return exists
        ? list.map((m) => (m.id === e.monitor.id ? merge(m) : m))
        : [...list, { ...e.monitor, uptime24h: null, recent: [] }].sort((a, b) => a.name.localeCompare(b.name));
    }
    case 'monitor-deleted':
      return list.filter((m) => m.id !== e.id);
    default:
      return list;
  }
}

export function DashboardPage() {
  useDocumentTitle('Monitors');
  const now = useNow();
  const monitors = useResource(api.monitors, 'monitors');
  const openIncidents = useResource(() => api.incidents('open'), 'open-incidents');
  const [formOpen, setFormOpen] = useState(false);
  const [initial, setInitial] = useState<{ name: string; url: string } | undefined>(undefined);

  const { setData: setMonitors, reload: reloadMonitors } = monitors;
  const { reload: reloadIncidents } = openIncidents;
  // Re-read limits whenever the set of monitors or their intervals change.
  const scheduleKey = (monitors.data ?? []).map((m) => `${m.id}:${m.intervalSec}:${m.isPaused}`).join(',');
  const usage = useUsage(scheduleKey || 0);

  // Live events update status and latency instantly; aggregates (uptime %) refresh quietly.
  // On Cloudflare's free plan every refresh spends part of the daily read quota, so it is slower there.
  const refreshMs = usage?.runtime === 'cloudflare' ? 120_000 : 30_000;
  useEffect(() => {
    const t = setInterval(reloadMonitors, refreshMs);
    return () => clearInterval(t);
  }, [reloadMonitors, refreshMs]);
  const live = useLiveEvents(
    useCallback(
      (e: LiveEvent) => {
        setMonitors((list) => applyLive(list, e));
        if (e.type === 'incident' || e.type === 'monitor-deleted') reloadIncidents();
      },
      [setMonitors, reloadIncidents],
    ),
  );

  const counts = useMemo(() => {
    const list = monitors.data ?? [];
    const c = { up: 0, down: 0, paused: 0, pending: 0 };
    for (const m of list) c[m.status]++;
    const withUptime = list.filter((m) => m.uptime24h !== null);
    const avg = withUptime.length ? withUptime.reduce((a, m) => a + (m.uptime24h as number), 0) / withUptime.length : null;
    return { ...c, total: list.length, avg };
  }, [monitors.data]);

  const openAdd = (preset?: { name: string; url: string }) => {
    setInitial(preset);
    setFormOpen(true);
  };

  const onSaved = (m: Monitor) => {
    setFormOpen(false);
    setMonitors((list) => applyLive(list, { type: 'monitor', monitor: m }));
    // Kick off a first check right away so the new row isn't empty.
    void api.checkNow(m.id).catch(() => undefined);
  };

  return (
    <div className="page">
      <div className="page-header">
        <div className="title-block">
          <div className="row">
            <h1>Monitors</h1>
            <LiveIndicator state={live} />
          </div>
          <p className="muted">
            {counts.total === 0 ? 'Watch your websites and APIs around the clock.' : `${counts.total} monitor${counts.total === 1 ? '' : 's'} · checks run continuously in the background`}
          </p>
        </div>
        <button type="button" className="btn btn-primary" onClick={() => openAdd()}>
          <Icon name="plus" /> Add monitor
        </button>
      </div>

      {monitors.error && !monitors.data ? (
        <ErrorState error={monitors.error} onRetry={monitors.reload} />
      ) : monitors.loading && !monitors.data ? (
        <LoadingState />
      ) : (
        <div className="stack">
          {openIncidents.data && openIncidents.data.length > 0 && <OpenIncidentsBanner incidents={openIncidents.data} now={now} />}

          {counts.total > 0 && (
            <div className="stats">
              <div className="card stat">
                <div className="stat-label">Up</div>
                <div className="stat-value up">{counts.up}</div>
              </div>
              <div className="card stat">
                <div className="stat-label">Down</div>
                <div className={`stat-value ${counts.down ? 'down' : ''}`}>{counts.down}</div>
              </div>
              <div className="card stat">
                <div className="stat-label">Paused / pending</div>
                <div className="stat-value">{counts.paused + counts.pending}</div>
              </div>
              <div className="card stat">
                <div className="stat-label">Avg uptime (24h)</div>
                <div className="stat-value">{formatUptime(counts.avg)}</div>
              </div>
            </div>
          )}

          {usage && usage.budgetPerDay !== null && <BudgetMeter usage={usage} />}

          <div className="card">
            {counts.total === 0 ? (
              <EmptyState title="No monitors yet">
                <p>Add a URL and Pulse will check it on a schedule, open an incident when it goes down and alert you.</p>
                <button type="button" className="btn btn-primary" onClick={() => openAdd()}>
                  <Icon name="plus" /> Add your first monitor
                </button>
                <div className="suggestions">
                  <span className="subtle">or try:</span>
                  {SUGGESTIONS.map((s) => (
                    <button key={s.url} type="button" className="btn btn-sm" onClick={() => openAdd(s)}>
                      {s.name}
                    </button>
                  ))}
                </div>
              </EmptyState>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Monitor</th>
                      <th>Status</th>
                      <th className="right">Uptime 24h</th>
                      <th>Response time</th>
                      <th className="hide-sm">TLS cert</th>
                      <th className="right">Last check</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(monitors.data ?? []).map((m) => (
                      <MonitorRow key={m.id} m={m} now={now} />
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      <MonitorForm open={formOpen} initial={initial} onClose={() => setFormOpen(false)} onSaved={onSaved} />
    </div>
  );
}

function MonitorRow({ m, now }: { m: MonitorSummary; now: number }) {
  const days = m.sslExpiresAt ? daysUntil(m.sslExpiresAt, now) : null;
  return (
    <tr className="clickable" onClick={() => navigate(`/monitors/${m.id}`)}>
      <td>
        <div className="monitor-name">
          <StatusDot status={m.status} />
          <div style={{ minWidth: 0 }}>
            <Link to={`/monitors/${m.id}`} className="name" onClick={(e) => e.stopPropagation()}>
              {m.name}
            </Link>
            <div className="mono subtle truncate" style={{ maxWidth: 280 }}>
              {hostOf(m.url)} · {formatInterval(m.intervalSec)}
            </div>
          </div>
        </div>
      </td>
      <td>
        <StatusBadge status={m.status} />
      </td>
      <td className="right num">{formatUptime(m.uptime24h)}</td>
      <td>
        <div className="row">
          <Sparkline points={m.recent} />
          <span className="num muted" style={{ minWidth: 56 }}>
            {m.status === 'down' ? '—' : formatMs(m.lastLatencyMs)}
          </span>
        </div>
      </td>
      <td className="hide-sm">
        {days === null ? (
          <span className="subtle">—</span>
        ) : (
          <span className={`badge ${days < 0 ? 'down' : days < 14 ? 'warn' : ''}`}>{days < 0 ? 'Expired' : `${days}d left`}</span>
        )}
      </td>
      <td className="right subtle num">{m.isPaused ? 'paused' : timeAgo(m.lastCheckedAt, now)}</td>
    </tr>
  );
}

function OpenIncidentsBanner({ incidents, now }: { incidents: Incident[]; now: number }) {
  return (
    <div className="banner down" role="alert">
      <span className="dot down" style={{ marginTop: 5 }} aria-hidden="true" />
      <div className="banner-list">
        <strong>
          {incidents.length} active incident{incidents.length === 1 ? '' : 's'}
        </strong>
        {incidents.map((i) => (
          <span key={i.id}>
            <Link to={`/monitors/${i.monitorId}`}>{i.monitorName}</Link> down for {formatDuration(now - i.startedAt)} — {i.cause}
          </span>
        ))}
      </div>
    </div>
  );
}

/** How much of the server's daily check budget the active monitors use (shown when a budget is set). */
function BudgetMeter({ usage }: { usage: Usage }) {
  const budget = usage.budgetPerDay ?? 0;
  const used = Math.min(usage.checksPerDay, budget);
  const ratio = budget > 0 ? used / budget : 0;
  const fmt = (n: number) => n.toLocaleString('en-US');
  return (
    <div className="card budget">
      <div className="budget-head">
        <span>
          <strong>Daily check budget</strong>{' '}
          <span className="subtle">
            {usage.runtime === 'cloudflare' ? 'sized to stay inside Cloudflare’s free plan' : 'set by CHECK_BUDGET_PER_DAY'}
          </span>
        </span>
        <span className="num">
          {fmt(usage.checksPerDay)} / {fmt(budget)} checks per day
        </span>
      </div>
      <div
        className={`meter ${ratio >= 0.9 ? 'warn' : ''}`}
        role="meter"
        aria-label="Daily check budget used"
        aria-valuemin={0}
        aria-valuemax={budget}
        aria-valuenow={used}
      >
        <span style={{ width: `${Math.round(ratio * 100)}%` }} />
      </div>
    </div>
  );
}

import { useEffect } from 'react';
import type { OverallStatus } from '../../../shared/types';
import { api } from '../api';
import { UptimeBars } from '../components/charts';
import { ErrorState, Icon, LoadingState, StatusBadge } from '../components/ui';
import { formatDateTime, formatDuration, formatUptime, timeAgo } from '../format';
import { useDocumentTitle, useNow, useResource } from '../hooks';
import { Link } from '../router';
import { Logo } from './Login';

const HEADLINE: Record<OverallStatus, string> = {
  operational: 'All systems operational',
  partial_outage: 'Some systems are experiencing issues',
  major_outage: 'Major outage in progress',
  unknown: 'Status not yet available',
};

/** Public, unauthenticated page. Refreshes itself every 30 seconds. */
export function StatusPage() {
  const now = useNow(10_000);
  const status = useResource(api.publicStatus, 'public');
  const { reload } = status;
  useDocumentTitle(status.data?.title ?? 'Status');

  useEffect(() => {
    const t = setInterval(reload, 30_000);
    return () => clearInterval(t);
  }, [reload]);

  return (
    <main className="status-page">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div className="brand">
          <Logo size={26} /> {status.data?.title ?? 'System Status'}
        </div>
        {status.data && <span className="subtle">Updated {timeAgo(status.data.generatedAt, now)}</span>}
      </div>

      {status.error && !status.data ? (
        <div style={{ marginTop: 24 }}>
          <ErrorState error={status.error} onRetry={status.reload} />
        </div>
      ) : !status.data ? (
        <div style={{ marginTop: 24 }}>
          <LoadingState rows={5} />
        </div>
      ) : (
        <>
          <div className={`status-hero ${status.data.overall}`} role="status">
            <Icon name={status.data.overall === 'operational' ? 'check' : status.data.overall === 'unknown' ? 'pulse' : 'alert'} size={22} />
            {HEADLINE[status.data.overall]}
          </div>

          {status.data.monitors.length === 0 ? (
            <div className="card card-body subtle">No public services are listed yet.</div>
          ) : (
            <section className="card" aria-label="Services">
              {status.data.monitors.map((m) => (
                <div key={m.id} className="status-row">
                  <div className="status-row-head">
                    <strong>{m.name}</strong>
                    <div className="row">
                      <span className="subtle num">{formatUptime(m.uptime90d)} uptime</span>
                      <StatusBadge status={m.status} />
                    </div>
                  </div>
                  <UptimeBars days={m.daily} />
                </div>
              ))}
            </section>
          )}

          <h2 style={{ margin: '32px 0 12px' }}>Past incidents</h2>
          <section className="card" aria-label="Recent incidents">
            {status.data.incidents.length === 0 ? (
              <div className="card-body subtle">No incidents in the last 14 days.</div>
            ) : (
              status.data.incidents.map((i) => (
                <div key={i.id} className="incident-item">
                  <div>
                    <strong>{i.monitorName}</strong> {i.resolvedAt ? 'was unavailable' : 'is unavailable'}
                    <div className="subtle num">
                      {formatDateTime(i.startedAt)} · {formatDuration((i.resolvedAt ?? now) - i.startedAt)}
                    </div>
                  </div>
                  {i.resolvedAt ? <span className="badge up">Resolved</span> : <span className="badge down">Investigating</span>}
                </div>
              ))
            )}
          </section>
        </>
      )}
      <p className="footer-note">
        Powered by <Link to="/">Pulse</Link> · this page refreshes automatically
      </p>
    </main>
  );
}

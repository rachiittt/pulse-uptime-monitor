import { useEffect } from 'react';
import type { OverallStatus, PublicStatus } from '../../../shared/types';
import { api } from '../api';
import { UptimeBars } from '../components/charts';
import { ErrorState, Icon, LoadingState, StatusDot } from '../components/ui';
import { formatUptime, timeAgo } from '../format';
import { useDocumentTitle, useNow, useResource } from '../hooks';
import { Link } from '../router';
import { Logo } from './Login';

const HEADLINE: Record<OverallStatus, string> = {
  operational: 'All systems operational',
  partial_outage: 'Some systems are having issues',
  major_outage: 'Major outage in progress',
  unknown: 'Waiting for the first checks',
};

const STEPS: Array<{ title: string; body: string }> = [
  {
    title: 'Probe',
    body: 'Each monitor is checked on a fixed schedule: status code, response time, an optional keyword in the page, and TLS certificate expiry.',
  },
  {
    title: 'Confirm',
    body: 'An incident opens only after several failures in a row, so one network blip never wakes anyone. Downtime is dated to the first failed check.',
  },
  {
    title: 'Alert',
    body: 'Discord, Slack or any webhook. Deliveries are retried with backoff and never sent twice for the same event.',
  },
  {
    title: 'Publish',
    body: 'The public status page updates by itself and never exposes internal URLs or error details.',
  },
];

const ENGINEERING: Array<{ title: string; body: string }> = [
  {
    title: 'SSRF protection',
    body: 'Monitors fetch URLs that people type in, so private networks and cloud metadata addresses are refused. On Node the check runs at connect time, which also defeats DNS rebinding.',
  },
  {
    title: 'Atomic incidents',
    body: 'A check, the monitor’s health and the incident change in one SQLite transaction, and a partial unique index makes a second open incident impossible.',
  },
  {
    title: 'Rollups, not table scans',
    body: 'Hourly and daily totals are kept in step with every check, so a 90-day status page reads about 90 rows per service instead of 130,000.',
  },
  {
    title: 'One core, two runtimes',
    body: 'The same TypeScript core runs as a Node server in Docker, or for $0 on Cloudflare as a single Durable Object with SQLite storage and alarms.',
  },
  {
    title: 'Live by default',
    body: 'Server-Sent Events push every result to open dashboards the moment it is recorded.',
  },
  {
    title: 'Tested against real servers',
    body: 'Over 100 tests, including an outage → incident → webhook → recovery run against real local HTTP servers, and query-plan checks for the hot paths.',
  },
];

/** Public front page for visitors who are not signed in. */
export function LandingPage() {
  useDocumentTitle('Uptime monitoring and status pages');
  const meta = useResource(api.meta, 'meta');

  return (
    <div className="landing">
      <header className="landing-nav">
        <span className="brand">
          <Logo /> Pulse
        </span>
        <nav className="row" aria-label="Site">
          <Link to="/status" className="btn btn-sm btn-ghost">
            Status page
          </Link>
          <Link to="/login" className="btn btn-sm">
            Sign in
          </Link>
        </nav>
      </header>

      <main id="main">
        <section className="landing-hero">
          <div className="landing-copy">
            <h1>Know your site is down before your users do.</h1>
            <p className="lead">
              Pulse checks your websites and APIs around the clock, opens an incident when something breaks, alerts your team,
              and keeps customers informed with a public status page.
            </p>
            <div className="row">
              <Link to="/status" className="btn btn-primary">
                Open the live status page
              </Link>
              <Link to="/login" className="btn">
                Sign in to the dashboard
              </Link>
            </div>
          </div>
          <LivePreview />
        </section>

        <section className="landing-section" aria-labelledby="how">
          <h2 id="how">How it works</h2>
          <ol className="steps">
            {STEPS.map((s, i) => (
              <li key={s.title}>
                <span className="step-num" aria-hidden="true">
                  {i + 1}
                </span>
                <h3>{s.title}</h3>
                <p className="muted">{s.body}</p>
              </li>
            ))}
          </ol>
        </section>

        <section className="landing-section" aria-labelledby="eng">
          <h2 id="eng">Under the hood</h2>
          <dl className="facts">
            {ENGINEERING.map((f) => (
              <div key={f.title}>
                <dt>{f.title}</dt>
                <dd className="muted">{f.body}</dd>
              </div>
            ))}
          </dl>
        </section>
      </main>

      <footer className="landing-footer subtle">
        <span>
          {meta.data?.runtime === 'cloudflare'
            ? 'This deployment runs on Cloudflare Workers’ free plan.'
            : meta.data?.runtime === 'node'
              ? 'This deployment runs on Node.js.'
              : 'Pulse'}
        </span>
        {meta.data?.sourceUrl && (
          <a href={meta.data.sourceUrl} target="_blank" rel="noopener noreferrer">
            Source code <Icon name="external" size={12} />
          </a>
        )}
      </footer>
    </div>
  );
}

/** Real data from this deployment's public status endpoint, refreshed every 30 s. */
function LivePreview() {
  const now = useNow(10_000);
  const status = useResource(api.publicStatus, 'public');
  const { reload } = status;
  useEffect(() => {
    const t = setInterval(reload, 30_000);
    return () => clearInterval(t);
  }, [reload]);

  return (
    <section className="card live-preview" aria-label="Live status from this deployment">
      <div className="card-header">
        <h2>Live from this deployment</h2>
        {status.data && <span className="subtle">updated {timeAgo(status.data.generatedAt, now)}</span>}
      </div>
      {status.error && !status.data ? (
        <div className="card-body">
          <ErrorState error={status.error} onRetry={reload} />
        </div>
      ) : !status.data ? (
        <div className="card-body">
          <LoadingState rows={3} />
        </div>
      ) : (
        <PreviewBody status={status.data} />
      )}
    </section>
  );
}

function PreviewBody({ status }: { status: PublicStatus }) {
  if (status.monitors.length === 0) {
    return (
      <div className="card-body stack" style={{ gap: 8 }}>
        <strong>No public services yet</strong>
        <p className="muted">Sign in and add a monitor; it appears here and on the status page after its first check.</p>
      </div>
    );
  }
  const shown = status.monitors.slice(0, 4);
  return (
    <div>
      <div className={`preview-headline ${status.overall}`} role="status">
        <Icon name={status.overall === 'operational' ? 'check' : status.overall === 'unknown' ? 'pulse' : 'alert'} />
        {HEADLINE[status.overall]}
      </div>
      {shown.map((m) => (
        <div key={m.id} className="status-row">
          <div className="status-row-head">
            <span className="row" style={{ gap: 8 }}>
              <StatusDot status={m.status} />
              <strong>{m.name}</strong>
            </span>
            <span className="subtle num">{formatUptime(m.uptime90d)} uptime</span>
          </div>
          <UptimeBars days={m.daily} />
        </div>
      ))}
      {status.monitors.length > shown.length && (
        <div className="card-body subtle">
          <Link to="/status">and {status.monitors.length - shown.length} more on the status page</Link>
        </div>
      )}
    </div>
  );
}

import { useCallback, useState } from 'react';
import type { LiveEvent } from '../../../shared/types';
import { api } from '../api';
import { EmptyState, ErrorState, LoadingState } from '../components/ui';
import { formatDateTime, formatDuration } from '../format';
import { useDocumentTitle, useLiveEvents, useNow, useResource } from '../hooks';
import { Link } from '../router';

export function IncidentsPage() {
  useDocumentTitle('Incidents');
  const now = useNow();
  const [filter, setFilter] = useState<'open' | 'all'>('all');
  const incidents = useResource(() => api.incidents(filter), filter);
  const { reload } = incidents;
  useLiveEvents(useCallback((e: LiveEvent) => e.type === 'incident' && reload(), [reload]));

  return (
    <div className="page">
      <div className="page-header">
        <div className="title-block">
          <h1>Incidents</h1>
          <p className="muted">An incident opens after consecutive failed checks and resolves on the first success.</p>
        </div>
        <div className="actions" role="group" aria-label="Filter incidents">
          {(['all', 'open'] as const).map((f) => (
            <button key={f} type="button" className={`btn btn-sm ${filter === f ? 'btn-primary' : ''}`} aria-pressed={filter === f} onClick={() => setFilter(f)}>
              {f === 'all' ? 'All' : 'Ongoing'}
            </button>
          ))}
        </div>
      </div>
      {incidents.error && !incidents.data ? (
        <ErrorState error={incidents.error} onRetry={incidents.reload} />
      ) : !incidents.data ? (
        <LoadingState />
      ) : incidents.data.length === 0 ? (
        <div className="card">
          <EmptyState icon="check" title={filter === 'open' ? 'Nothing is down' : 'No incidents yet'}>
            <p>{filter === 'open' ? 'All monitors are passing their checks.' : 'When a monitor goes down, its incident timeline shows up here.'}</p>
          </EmptyState>
        </div>
      ) : (
        <div className="card table-wrap">
          <table>
            <thead>
              <tr>
                <th>Monitor</th>
                <th>Started</th>
                <th className="right">Duration</th>
                <th>Cause</th>
                <th>State</th>
              </tr>
            </thead>
            <tbody>
              {incidents.data.map((i) => (
                <tr key={i.id}>
                  <td>
                    <Link to={`/monitors/${i.monitorId}`}>{i.monitorName}</Link>
                  </td>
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
    </div>
  );
}

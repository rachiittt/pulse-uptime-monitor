import { useState, type FormEvent } from 'react';
import type { AlertChannel, ChannelKind } from '../../../shared/types';
import { api, ApiError } from '../api';
import { ConfirmDialog, EmptyState, ErrorState, Icon, LoadingState } from '../components/ui';
import { formatDateTime } from '../format';
import { useDocumentTitle, useResource } from '../hooks';

const KINDS: Array<{ value: ChannelKind; label: string; hint: string }> = [
  { value: 'discord', label: 'Discord', hint: 'Server settings → Integrations → Webhooks → New webhook → Copy URL' },
  { value: 'slack', label: 'Slack', hint: 'Create an app with an Incoming Webhook and copy its URL' },
  { value: 'webhook', label: 'Generic webhook', hint: 'Pulse POSTs JSON: { event, monitor, incident }' },
];

export function AlertsPage() {
  useDocumentTitle('Alerts');
  const channels = useResource(api.channels, 'channels');
  const deliveries = useResource(api.deliveries, 'deliveries');
  const [toDelete, setToDelete] = useState<AlertChannel | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [rowMessage, setRowMessage] = useState<Record<number, { ok: boolean; text: string }>>({});
  const [busyRow, setBusyRow] = useState<number | null>(null);

  const test = async (c: AlertChannel) => {
    setBusyRow(c.id);
    try {
      const r = await api.testChannel(c.id);
      setRowMessage((m) => ({ ...m, [c.id]: r.ok ? { ok: true, text: 'Test message sent' } : { ok: false, text: `Failed: ${r.error ?? 'unknown error'}` } }));
    } catch (err) {
      setRowMessage((m) => ({ ...m, [c.id]: { ok: false, text: (err as Error).message } }));
    } finally {
      setBusyRow(null);
    }
  };

  const toggle = async (c: AlertChannel) => {
    setBusyRow(c.id);
    try {
      const updated = await api.setChannelEnabled(c.id, !c.enabled);
      channels.setData((list) => list?.map((x) => (x.id === c.id ? updated : x)) ?? list);
    } catch (err) {
      setRowMessage((m) => ({ ...m, [c.id]: { ok: false, text: (err as Error).message } }));
    } finally {
      setBusyRow(null);
    }
  };

  const doDelete = async () => {
    if (!toDelete) return;
    setDeleting(true);
    try {
      await api.deleteChannel(toDelete.id);
      channels.setData((list) => list?.filter((x) => x.id !== toDelete.id) ?? list);
      setToDelete(null);
    } catch (err) {
      setRowMessage((m) => ({ ...m, [toDelete.id]: { ok: false, text: (err as Error).message } }));
      setToDelete(null);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="page">
      <div className="page-header">
        <div className="title-block">
          <h1>Alerts</h1>
          <p className="muted">Where Pulse sends a message when an incident opens or resolves. Failed deliveries are retried with backoff.</p>
        </div>
      </div>
      <div className="stack">
        <AddChannelForm onAdded={(c) => channels.setData((list) => [...(list ?? []), c])} />

        <section className="card" aria-labelledby="ch-title">
          <div className="card-header">
            <h2 id="ch-title">Channels</h2>
          </div>
          {channels.error && !channels.data ? (
            <div className="card-body">
              <ErrorState error={channels.error} onRetry={channels.reload} />
            </div>
          ) : !channels.data ? (
            <div className="card-body">
              <LoadingState rows={2} />
            </div>
          ) : channels.data.length === 0 ? (
            <EmptyState icon="bell" title="No alert channels">
              <p>Add a Discord, Slack or webhook URL above to get notified when something goes down.</p>
            </EmptyState>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Type</th>
                    <th>Destination</th>
                    <th>State</th>
                    <th className="right">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {channels.data.map((c) => (
                    <tr key={c.id}>
                      <td>
                        <strong>{c.name}</strong>
                        {rowMessage[c.id] && (
                          <div className={rowMessage[c.id]?.ok ? 'stat-value up' : 'error'} style={{ fontSize: 12.5, fontWeight: 500 }} role="status">
                            {rowMessage[c.id]?.text}
                          </div>
                        )}
                      </td>
                      <td>{KINDS.find((k) => k.value === c.kind)?.label}</td>
                      <td className="mono subtle">{c.urlPreview}</td>
                      <td>{c.enabled ? <span className="badge up">Enabled</span> : <span className="badge">Disabled</span>}</td>
                      <td className="right">
                        <div className="actions" style={{ justifyContent: 'flex-end', flexWrap: 'nowrap' }}>
                          <button type="button" className="btn btn-sm" disabled={busyRow === c.id} onClick={() => test(c)}>
                            Send test
                          </button>
                          <button type="button" className="btn btn-sm" disabled={busyRow === c.id} onClick={() => toggle(c)}>
                            {c.enabled ? 'Disable' : 'Enable'}
                          </button>
                          <button type="button" className="btn btn-sm btn-danger icon-btn" aria-label={`Delete ${c.name}`} onClick={() => setToDelete(c)}>
                            <Icon name="trash" size={14} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="card" aria-labelledby="dl-title">
          <div className="card-header">
            <h2 id="dl-title">Delivery log</h2>
            <button type="button" className="btn btn-sm btn-ghost" onClick={deliveries.reload}>
              <Icon name="refresh" size={14} /> Refresh
            </button>
          </div>
          {deliveries.error && !deliveries.data ? (
            <div className="card-body">
              <ErrorState error={deliveries.error} onRetry={deliveries.reload} />
            </div>
          ) : !deliveries.data ? (
            <div className="card-body">
              <LoadingState rows={2} />
            </div>
          ) : deliveries.data.length === 0 ? (
            <div className="card-body subtle">No alerts sent yet.</div>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Monitor</th>
                    <th>Event</th>
                    <th>Channel</th>
                    <th>Result</th>
                    <th className="right">Attempts</th>
                  </tr>
                </thead>
                <tbody>
                  {deliveries.data.map((d) => (
                    <tr key={d.id}>
                      <td className="num">{formatDateTime(d.createdAt)}</td>
                      <td>{d.monitorName}</td>
                      <td>{d.event === 'opened' ? 'Went down' : 'Recovered'}</td>
                      <td>{d.channelName}</td>
                      <td>
                        {d.status === 'sent' ? (
                          <span className="badge up">Sent</span>
                        ) : d.status === 'failed' ? (
                          <span className="badge down" title={d.error ?? undefined}>
                            Failed{d.responseCode ? ` (${d.responseCode})` : ''}
                          </span>
                        ) : (
                          <span className="badge pending">Sending</span>
                        )}
                      </td>
                      <td className="right num">{d.attempts}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      <ConfirmDialog
        open={toDelete !== null}
        title={`Delete ${toDelete?.name ?? 'channel'}?`}
        message="Pulse will stop sending alerts to this destination. Its delivery history is deleted too."
        confirmLabel="Delete channel"
        busy={deleting}
        onConfirm={doDelete}
        onClose={() => setToDelete(null)}
      />
    </div>
  );
}

function AddChannelForm({ onAdded }: { onAdded: (c: AlertChannel) => void }) {
  const [kind, setKind] = useState<ChannelKind>('discord');
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const local: Record<string, string> = {};
    if (!name.trim()) local.name = 'Name is required';
    if (!/^https?:\/\/.+/i.test(url.trim())) local.url = 'Paste the full webhook URL (https://…)';
    setErrors(local);
    setFormError(null);
    if (Object.keys(local).length) return;
    setSaving(true);
    try {
      onAdded(await api.createChannel({ kind, name: name.trim(), url: url.trim() }));
      setName('');
      setUrl('');
    } catch (err) {
      if (err instanceof ApiError && Object.keys(err.fields).length) setErrors(err.fields);
      else setFormError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="card card-body stack" onSubmit={submit} noValidate aria-labelledby="add-ch-title">
      <h2 id="add-ch-title">Add a channel</h2>
      {formError && (
        <div className="form-error" role="alert">
          {formError}
        </div>
      )}
      <div className="grid-2">
        <div className="field">
          <label htmlFor="ch-kind">Type</label>
          <select id="ch-kind" className="input" value={kind} onChange={(e) => setKind(e.target.value as ChannelKind)}>
            {KINDS.map((k) => (
              <option key={k.value} value={k.value}>
                {k.label}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="ch-name">Name</label>
          <input id="ch-name" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="#ops-alerts" maxLength={100} aria-invalid={errors.name ? true : undefined} />
          {errors.name && <span className="error">{errors.name}</span>}
        </div>
      </div>
      <div className="field">
        <label htmlFor="ch-url">Webhook URL</label>
        <input id="ch-url" className="input mono" type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://discord.com/api/webhooks/…" aria-invalid={errors.url ? true : undefined} />
        <span className="hint">{KINDS.find((k) => k.value === kind)?.hint}. The URL is a secret: Pulse never shows it again in full.</span>
        {errors.url && <span className="error">{errors.url}</span>}
      </div>
      <div>
        <button type="submit" className="btn btn-primary" disabled={saving}>
          <Icon name="plus" /> {saving ? 'Adding…' : 'Add channel'}
        </button>
      </div>
    </form>
  );
}

import { useEffect, useState, type FormEvent } from 'react';
import type { Monitor } from '../../../shared/types';
import { api, ApiError, type MonitorPayload } from '../api';
import { useUsage } from '../hooks';
import { Dialog } from './ui';

const INTERVALS = [
  [30, 'Every 30 seconds'],
  [60, 'Every minute'],
  [300, 'Every 5 minutes'],
  [600, 'Every 10 minutes'],
  [1800, 'Every 30 minutes'],
  [3600, 'Every hour'],
] as const;

/** Fields that render their own error message below the input. */
const SHOWN_FIELDS = new Set(['name', 'url', 'intervalSec', 'timeoutMs', 'expectedStatus', 'keyword']);

interface FormState {
  name: string;
  url: string;
  intervalSec: number;
  method: 'GET' | 'HEAD';
  timeoutSec: string;
  expectedStatus: string;
  keyword: string;
  failureThreshold: number;
  isPublic: boolean;
}

const blank: FormState = {
  name: '',
  url: 'https://',
  intervalSec: 60,
  method: 'GET',
  timeoutSec: '10',
  expectedStatus: '200-399',
  keyword: '',
  failureThreshold: 2,
  isPublic: true,
};

const fromMonitor = (m: Monitor): FormState => ({
  name: m.name,
  url: m.url,
  intervalSec: m.intervalSec,
  method: m.method,
  timeoutSec: String(m.timeoutMs / 1000),
  expectedStatus: m.expectedStatus,
  keyword: m.keyword ?? '',
  failureThreshold: m.failureThreshold,
  isPublic: m.isPublic,
});

/** Client-side checks mirror the server's rules for instant feedback; the server stays authoritative. */
function localErrors(f: FormState): Record<string, string> {
  const e: Record<string, string> = {};
  if (!f.name.trim()) e.name = 'Name is required';
  try {
    const u = new URL(f.url.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error();
  } catch {
    e.url = 'Enter a full URL starting with http:// or https://';
  }
  const t = Number(f.timeoutSec);
  if (!Number.isFinite(t) || t < 1 || t > 30) e.timeoutMs = 'Timeout must be between 1 and 30 seconds';
  else if (t > f.intervalSec) e.timeoutMs = 'Timeout must be shorter than the check interval';
  if (f.keyword.trim() && f.method === 'HEAD') e.keyword = 'Keyword checks need the GET method';
  return e;
}

export function MonitorForm({
  open,
  monitor,
  initial,
  onClose,
  onSaved,
}: {
  open: boolean;
  monitor?: Monitor | null;
  initial?: Partial<FormState>;
  onClose: () => void;
  onSaved: (m: Monitor) => void;
}) {
  const [form, setForm] = useState<FormState>(blank);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const minInterval = useUsage()?.minIntervalSec ?? 0;
  const intervals = INTERVALS.filter(([v]) => v >= minInterval);

  useEffect(() => {
    if (!open) return;
    setForm(monitor ? fromMonitor(monitor) : { ...blank, ...initial });
    setErrors({});
    setFormError(null);
  }, [open, monitor, initial]);

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => setForm((f) => ({ ...f, [key]: value }));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const local = localErrors(form);
    setErrors(local);
    setFormError(null);
    if (Object.keys(local).length) return;

    const payload: MonitorPayload = {
      name: form.name.trim(),
      url: form.url.trim(),
      method: form.method,
      intervalSec: form.intervalSec,
      timeoutMs: Math.round(Number(form.timeoutSec) * 1000),
      expectedStatus: form.expectedStatus.trim() || '200-399',
      keyword: form.keyword.trim() || null,
      failureThreshold: form.failureThreshold,
      isPublic: form.isPublic,
    };
    setSaving(true);
    try {
      const saved = monitor ? await api.updateMonitor(monitor.id, payload) : await api.createMonitor(payload);
      onSaved(saved);
    } catch (err) {
      if (err instanceof ApiError && Object.keys(err.fields).length) {
        setErrors(err.fields);
        // A field this form has no input for must not fail silently.
        const unshown = Object.entries(err.fields).filter(([k]) => !SHOWN_FIELDS.has(k));
        if (unshown.length) setFormError(unshown.map(([, v]) => v).join(' '));
      } else setFormError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const fieldProps = (key: string) => ({
    'aria-invalid': errors[key] ? true : undefined,
    'aria-describedby': errors[key] ? `${key}-error` : undefined,
  });
  const FieldError = ({ name }: { name: string }) =>
    errors[name] ? (
      <span className="error" id={`${name}-error`}>
        {errors[name]}
      </span>
    ) : null;

  return (
    <Dialog
      open={open}
      title={monitor ? `Edit ${monitor.name}` : 'Add monitor'}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button type="submit" form="monitor-form" className="btn btn-primary" disabled={saving}>
            {saving ? 'Saving…' : monitor ? 'Save changes' : 'Start monitoring'}
          </button>
        </>
      }
    >
      <form id="monitor-form" className="stack" onSubmit={submit} noValidate>
        {formError && (
          <div className="form-error" role="alert">
            {formError}
          </div>
        )}
        <div className="field">
          <label htmlFor="m-name">Name</label>
          <input id="m-name" className="input" value={form.name} onChange={(e) => set('name', e.target.value)} placeholder="Marketing site" autoFocus maxLength={100} {...fieldProps('name')} />
          <FieldError name="name" />
        </div>
        <div className="field">
          <label htmlFor="m-url">URL to check</label>
          <input id="m-url" className="input mono" type="url" inputMode="url" value={form.url} onChange={(e) => set('url', e.target.value)} placeholder="https://example.com/health" {...fieldProps('url')} />
          <FieldError name="url" />
        </div>
        <div className="grid-2">
          <div className="field">
            <label htmlFor="m-interval">Check frequency</label>
            <select id="m-interval" className="input" value={form.intervalSec} onChange={(e) => set('intervalSec', Number(e.target.value))} {...fieldProps('intervalSec')}>
              {intervals.map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
              {!intervals.some(([v]) => v === form.intervalSec) && <option value={form.intervalSec}>Every {form.intervalSec}s</option>}
            </select>
            <FieldError name="intervalSec" />
          </div>
          <div className="field">
            <label htmlFor="m-threshold">Alert after</label>
            <select id="m-threshold" className="input" value={form.failureThreshold} onChange={(e) => set('failureThreshold', Number(e.target.value))}>
              {[1, 2, 3, 4, 5].map((n) => (
                <option key={n} value={n}>
                  {n} failed check{n > 1 ? 's' : ''} in a row
                </option>
              ))}
            </select>
          </div>
        </div>
        <label className="check">
          <input type="checkbox" checked={form.isPublic} onChange={(e) => set('isPublic', e.target.checked)} />
          <span>
            Show on the public status page
            <br />
            <span className="subtle">Only the name and status are shown, never the URL.</span>
          </span>
        </label>

        <details className="advanced">
          <summary>Advanced options</summary>
          <div className="stack" style={{ marginTop: 12 }}>
            <div className="grid-2">
              <div className="field">
                <label htmlFor="m-method">HTTP method</label>
                <select id="m-method" className="input" value={form.method} onChange={(e) => set('method', e.target.value as 'GET' | 'HEAD')}>
                  <option value="GET">GET</option>
                  <option value="HEAD">HEAD</option>
                </select>
              </div>
              <div className="field">
                <label htmlFor="m-timeout">Timeout (seconds)</label>
                <input id="m-timeout" className="input num" type="number" min={1} max={30} step={1} value={form.timeoutSec} onChange={(e) => set('timeoutSec', e.target.value)} {...fieldProps('timeoutMs')} />
                <FieldError name="timeoutMs" />
              </div>
            </div>
            <div className="field">
              <label htmlFor="m-status">Expected status codes</label>
              <input id="m-status" className="input mono" value={form.expectedStatus} onChange={(e) => set('expectedStatus', e.target.value)} placeholder="200-399" {...fieldProps('expectedStatus')} />
              <span className="hint">Codes or ranges, comma separated, e.g. 200-299,301</span>
              <FieldError name="expectedStatus" />
            </div>
            <div className="field">
              <label htmlFor="m-keyword">Response must contain (optional)</label>
              <input id="m-keyword" className="input" value={form.keyword} onChange={(e) => set('keyword', e.target.value)} placeholder='e.g. "status":"ok"' maxLength={200} {...fieldProps('keyword')} />
              <span className="hint">Catches pages that return 200 but show an error.</span>
              <FieldError name="keyword" />
            </div>
          </div>
        </details>
      </form>
    </Dialog>
  );
}

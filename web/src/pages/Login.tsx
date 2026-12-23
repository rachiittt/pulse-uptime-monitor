import { useState, type FormEvent } from 'react';
import { api } from '../api';
import { Icon } from '../components/ui';
import { useDocumentTitle } from '../hooks';
import { Link } from '../router';

export function LoginPage({ onLoggedIn }: { onLoggedIn: () => void }) {
  useDocumentTitle('Log in');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!password) {
      setError('Enter the admin password');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.login(password);
      onLoggedIn();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <main className="auth-wrap">
      <form className="card auth-card" onSubmit={submit} noValidate>
        <div className="stack" style={{ gap: 8 }}>
          <div className="brand">
            <Logo /> Pulse
          </div>
          <h1>Sign in to your dashboard</h1>
          <p className="muted">Uptime monitoring, incidents and status pages.</p>
        </div>
        <div className="field">
          <label htmlFor="password">Admin password</label>
          <input
            id="password"
            className="input"
            type="password"
            autoComplete="current-password"
            autoFocus
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? 'login-error' : undefined}
          />
          {error && (
            <span className="error" id="login-error" role="alert">
              {error}
            </span>
          )}
        </div>
        <button className="btn btn-primary" type="submit" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
        <p className="subtle" style={{ fontSize: 13 }}>
          Looking for service status? <Link to="/status">View the public status page</Link>
        </p>
      </form>
    </main>
  );
}

export function Logo({ size = 24 }: { size?: number }) {
  return (
    <span
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        borderRadius: 7,
        background: 'var(--brand)',
        color: '#fff',
        display: 'inline-grid',
        placeItems: 'center',
      }}
    >
      <Icon name="pulse" size={size * 0.62} />
    </span>
  );
}

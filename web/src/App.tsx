import { useCallback, useEffect, useState } from 'react';
import { api, setUnauthorizedHandler } from './api';
import { EmptyState, ErrorState, Icon, LoadingState } from './components/ui';
import { AlertsPage } from './pages/Alerts';
import { DashboardPage } from './pages/Dashboard';
import { IncidentsPage } from './pages/Incidents';
import { LandingPage } from './pages/Landing';
import { LoginPage, Logo } from './pages/Login';
import { MonitorDetailPage } from './pages/MonitorDetail';
import { StatusPage } from './pages/StatusPage';
import { Link, matchRoute, navigate, usePath, type Route } from './router';

type Auth = { state: 'checking' } | { state: 'in' } | { state: 'out' } | { state: 'error'; error: Error };

const NAV: Array<{ to: string; label: string; match: Route['name'][] }> = [
  { to: '/', label: 'Monitors', match: ['dashboard', 'monitor'] },
  { to: '/incidents', label: 'Incidents', match: ['incidents'] },
  { to: '/alerts', label: 'Alerts', match: ['alerts'] },
];

export function App() {
  const path = usePath();
  const route = matchRoute(path);
  const [auth, setAuth] = useState<Auth>({ state: 'checking' });

  const checkSession = useCallback(() => {
    setAuth({ state: 'checking' });
    api.session().then(
      (s) => setAuth({ state: s.authenticated ? 'in' : 'out' }),
      (error: Error) => setAuth({ state: 'error', error }),
    );
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => setAuth({ state: 'out' }));
    if (route.name !== 'status') checkSession();
    // Only on first load; the status page never needs a session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Signed in and on /login (e.g. a bookmark): go to the dashboard.
  useEffect(() => {
    if (auth.state === 'in' && route.name === 'login') navigate('/', { replace: true });
  }, [auth.state, route.name]);

  if (route.name === 'status') return <StatusPage />;

  if (auth.state === 'checking') {
    return (
      <div className="page">
        <LoadingState />
      </div>
    );
  }
  if (auth.state === 'error') {
    return (
      <div className="page">
        <ErrorState error={auth.error} onRetry={checkSession} />
      </div>
    );
  }
  if (auth.state === 'out') {
    // Visitors see the product page; any private page asks for the password.
    if (route.name === 'dashboard') return <LandingPage />;
    return (
      <LoginPage
        onLoggedIn={() => {
          if (route.name === 'login') navigate('/', { replace: true });
          setAuth({ state: 'in' });
        }}
      />
    );
  }
  if (route.name === 'login') return null; // redirected to the dashboard by the effect above

  const logout = async () => {
    try {
      await api.logout();
    } finally {
      setAuth({ state: 'out' });
    }
  };

  return (
    <>
      <a href="#main" className="sr-only">
        Skip to content
      </a>
      <header className="topbar">
        <div className="topbar-inner">
          <Link to="/" className="brand" aria-label="Pulse home">
            <Logo /> <span className="hide-sm">Pulse</span>
          </Link>
          <nav className="nav" aria-label="Main">
            {NAV.map((n) => (
              <Link key={n.to} to={n.to} aria-current={n.match.includes(route.name) ? 'page' : undefined}>
                {n.label}
              </Link>
            ))}
          </nav>
          <div className="topbar-actions">
            <a className="btn btn-sm btn-ghost" href="/status" target="_blank" rel="noopener">
              <span className="hide-sm">Status page</span> <Icon name="external" size={14} />
            </a>
            <button type="button" className="btn btn-sm" onClick={logout}>
              Log out
            </button>
          </div>
        </div>
      </header>
      <main id="main">
        {route.name === 'dashboard' && <DashboardPage />}
        {route.name === 'monitor' && <MonitorDetailPage key={route.id} id={route.id} />}
        {route.name === 'incidents' && <IncidentsPage />}
        {route.name === 'alerts' && <AlertsPage />}
        {route.name === 'not-found' && (
          <div className="page">
            <div className="card">
              <EmptyState icon="alert" title="Page not found">
                <p>That page doesn’t exist.</p>
                <Link to="/" className="btn">
                  Back to monitors
                </Link>
              </EmptyState>
            </div>
          </div>
        )}
      </main>
    </>
  );
}

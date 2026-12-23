import { useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from 'react';

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());
window.addEventListener('popstate', notify);

export function navigate(to: string, opts: { replace?: boolean } = {}): void {
  if (opts.replace) history.replaceState(null, '', to);
  else history.pushState(null, '', to);
  window.scrollTo(0, 0);
  notify();
}

export function usePath(): string {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => location.pathname,
  );
}

export type Route =
  | { name: 'dashboard' }
  | { name: 'login' }
  | { name: 'monitor'; id: number }
  | { name: 'incidents' }
  | { name: 'alerts' }
  | { name: 'status' }
  | { name: 'not-found' };

export function matchRoute(path: string): Route {
  const clean = path.replace(/\/+$/, '') || '/';
  if (clean === '/') return { name: 'dashboard' };
  if (clean === '/incidents') return { name: 'incidents' };
  if (clean === '/alerts') return { name: 'alerts' };
  if (clean === '/status') return { name: 'status' };
  if (clean === '/login') return { name: 'login' };
  const m = /^\/monitors\/(\d+)$/.exec(clean);
  if (m?.[1]) return { name: 'monitor', id: Number(m[1]) };
  return { name: 'not-found' };
}

export function Link({ to, onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { to: string }) {
  const handle = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(to);
  };
  return <a href={to} onClick={handle} {...rest} />;
}

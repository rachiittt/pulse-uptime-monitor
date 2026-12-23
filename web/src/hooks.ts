import { useCallback, useEffect, useRef, useState } from 'react';
import type { LiveEvent, Usage } from '../../shared/types';
import { api } from './api';

export interface Resource<T> {
  data: T | null;
  error: Error | null;
  loading: boolean;
  reload: () => void;
  setData: (fn: (prev: T | null) => T | null) => void;
}

/** Loads async data, re-running when `key` changes. Keeps stale data visible while reloading. */
export function useResource<T>(loader: () => Promise<T>, key: unknown): Resource<T> {
  const [data, setDataState] = useState<T | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    loaderRef.current().then(
      (d) => {
        if (cancelled) return;
        setDataState(d);
        setError(null);
        setLoading(false);
      },
      (e: Error) => {
        if (cancelled) return;
        setError(e);
        setLoading(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [key, nonce]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  const setData = useCallback((fn: (prev: T | null) => T | null) => setDataState(fn), []);
  return { data, error, loading, reload, setData };
}

export type LiveState = 'connecting' | 'live' | 'offline';

/** Subscribes to the server's Server-Sent Events stream. Reconnects automatically. */
export function useLiveEvents(onEvent: (e: LiveEvent) => void, enabled = true): LiveState {
  const [state, setState] = useState<LiveState>('connecting');
  const handler = useRef(onEvent);
  handler.current = onEvent;

  useEffect(() => {
    if (!enabled) return;
    const source = new EventSource('/api/events');
    const dispatch = (msg: MessageEvent<string>) => {
      try {
        handler.current(JSON.parse(msg.data) as LiveEvent);
      } catch {
        // ignore malformed frames
      }
    };
    for (const type of ['check', 'incident', 'monitor', 'monitor-deleted']) source.addEventListener(type, dispatch);
    source.onopen = () => setState('live');
    source.onerror = () => setState(source.readyState === EventSource.CLOSED ? 'offline' : 'connecting');
    return () => source.close();
  }, [enabled]);

  return state;
}

/** Current time, refreshed every `ms` — keeps "12s ago" labels honest. */
export function useNow(ms = 5000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/**
 * Width of an element. Measured synchronously when the element mounts (so the
 * first paint already has it), then kept current by a ResizeObserver.
 */
export function useElementWidth<T extends HTMLElement>(): [(el: T | null) => void, number] {
  const [width, setWidth] = useState(0);
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: T | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!el) return;
    setWidth(Math.floor(el.getBoundingClientRect().width));
    const ro = new ResizeObserver(([entry]) => {
      if (entry) setWidth(Math.floor(entry.contentRect.width));
    });
    ro.observe(el);
    observer.current = ro;
  }, []);
  return [ref, width];
}

export function useDocumentTitle(title: string): void {
  useEffect(() => {
    document.title = title ? `${title} · Pulse` : 'Pulse';
  }, [title]);
}

let usagePromise: Promise<Usage> | null = null;

/**
 * This server's scheduling limits (minimum interval, daily check budget).
 * Fetched once per page load and shared; refreshed after monitors change.
 */
export function useUsage(refreshKey: unknown = 0): Usage | null {
  const [usage, setUsage] = useState<Usage | null>(null);
  useEffect(() => {
    let cancelled = false;
    if (refreshKey !== 0 || !usagePromise) usagePromise = api.usage();
    usagePromise.then(
      (u) => !cancelled && setUsage(u),
      () => {
        usagePromise = null; // limits are optional UI hints; the server still enforces them
      },
    );
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);
  return usage;
}

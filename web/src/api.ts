import type {
  AlertChannel,
  AlertDelivery,
  ApiErrorBody,
  Check,
  Incident,
  Monitor,
  MonitorDetail,
  MonitorSummary,
  PublicMeta,
  PublicStatus,
  Usage,
} from '../../shared/types';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fields: Record<string, string> = {},
  ) {
    super(message);
  }
}

let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorized = fn;
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: {
        'x-pulse-csrf': '1',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'network', "Can't reach the Pulse server. Check that it is running and try again.");
  }
  if (res.status === 204) return undefined as T;
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    // non-JSON body (e.g. a proxy error page)
  }
  if (!res.ok) {
    const err = (data as ApiErrorBody | null)?.error;
    if (res.status === 401 && !path.startsWith('/api/auth/')) onUnauthorized?.();
    throw new ApiError(res.status, err?.code ?? 'http_error', err?.message ?? `Request failed (HTTP ${res.status})`, err?.fields);
  }
  return data as T;
}

export interface MonitorPayload {
  name: string;
  url: string;
  method: 'GET' | 'HEAD';
  intervalSec: number;
  timeoutMs: number;
  expectedStatus: string;
  keyword: string | null;
  failureThreshold: number;
  isPublic: boolean;
}

export const api = {
  session: () => request<{ authenticated: boolean }>('GET', '/api/auth/session'),
  login: (password: string) => request<{ authenticated: boolean }>('POST', '/api/auth/login', { password }),
  logout: () => request<{ authenticated: boolean }>('POST', '/api/auth/logout'),

  monitors: () => request<MonitorSummary[]>('GET', '/api/monitors'),
  monitor: (id: number) => request<MonitorDetail>('GET', `/api/monitors/${id}`),
  createMonitor: (m: MonitorPayload) => request<Monitor>('POST', '/api/monitors', m),
  updateMonitor: (id: number, patch: Partial<MonitorPayload> & { isPaused?: boolean }) =>
    request<Monitor>('PATCH', `/api/monitors/${id}`, patch),
  deleteMonitor: (id: number) => request<void>('DELETE', `/api/monitors/${id}`),
  checkNow: (id: number) => request<{ monitor: Monitor; check: Check }>('POST', `/api/monitors/${id}/check`),

  incidents: (status: 'open' | 'all') => request<Incident[]>('GET', `/api/incidents?status=${status}&limit=100`),

  channels: () => request<AlertChannel[]>('GET', '/api/channels'),
  createChannel: (c: { name: string; kind: AlertChannel['kind']; url: string }) =>
    request<AlertChannel>('POST', '/api/channels', c),
  setChannelEnabled: (id: number, enabled: boolean) => request<AlertChannel>('PATCH', `/api/channels/${id}`, { enabled }),
  deleteChannel: (id: number) => request<void>('DELETE', `/api/channels/${id}`),
  testChannel: (id: number) =>
    request<{ ok: boolean; statusCode: number | null; error: string | null }>('POST', `/api/channels/${id}/test`),
  deliveries: () => request<AlertDelivery[]>('GET', '/api/deliveries?limit=50'),

  publicStatus: () => request<PublicStatus>('GET', '/api/public/status'),
  meta: () => request<PublicMeta>('GET', '/api/meta'),
  usage: () => request<Usage>('GET', '/api/usage'),
};

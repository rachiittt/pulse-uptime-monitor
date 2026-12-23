// Types shared by the API server and the web client. The server is the source
// of truth; these describe the JSON it returns. Timestamps are epoch milliseconds.

export type HealthStatus = 'pending' | 'up' | 'down';
export type MonitorStatus = HealthStatus | 'paused';
export type HttpMethod = 'GET' | 'HEAD';

export interface Monitor {
  id: number;
  name: string;
  url: string;
  method: HttpMethod;
  intervalSec: number;
  timeoutMs: number;
  expectedStatus: string;
  keyword: string | null;
  failureThreshold: number;
  isPublic: boolean;
  isPaused: boolean;
  status: MonitorStatus;
  consecutiveFailures: number;
  lastCheckedAt: number | null;
  lastLatencyMs: number | null;
  lastError: string | null;
  sslExpiresAt: number | null;
  createdAt: number;
}

export interface Check {
  id: number;
  monitorId: number;
  checkedAt: number;
  ok: boolean;
  statusCode: number | null;
  latencyMs: number | null;
  error: string | null;
}

export interface Incident {
  id: number;
  monitorId: number;
  monitorName: string;
  startedAt: number;
  resolvedAt: number | null;
  cause: string;
}

export interface MonitorSummary extends Monitor {
  uptime24h: number | null;
  /** Latest checks, oldest first. */
  recent: Array<{ ok: boolean; latencyMs: number | null }>;
}

export interface LatencyStats {
  p50: number;
  p95: number;
  avg: number;
}

export interface LatencyBucket {
  start: number;
  avg: number | null;
  max: number | null;
  total: number;
  failures: number;
}

export interface DailyBar {
  /** UTC day, YYYY-MM-DD */
  day: string;
  total: number;
  ok: number;
  uptime: number | null;
}

export interface MonitorDetail {
  monitor: Monitor;
  uptime: { h24: number | null; d7: number | null; d30: number | null };
  latency: LatencyStats | null;
  latencySeries: LatencyBucket[];
  daily: DailyBar[];
  incidents: Incident[];
  recentChecks: Check[];
}

export type ChannelKind = 'discord' | 'slack' | 'webhook';

export interface AlertChannel {
  id: number;
  name: string;
  kind: ChannelKind;
  /** Masked: webhook URLs contain secrets and are never returned in full. */
  urlPreview: string;
  enabled: boolean;
  createdAt: number;
}

export interface AlertDelivery {
  id: number;
  channelId: number;
  channelName: string;
  incidentId: number;
  monitorName: string;
  event: 'opened' | 'resolved';
  status: 'pending' | 'sent' | 'failed';
  attempts: number;
  responseCode: number | null;
  error: string | null;
  createdAt: number;
}

export type OverallStatus = 'operational' | 'partial_outage' | 'major_outage' | 'unknown';

export interface PublicMonitor {
  id: number;
  name: string;
  status: MonitorStatus;
  uptime90d: number | null;
  daily: DailyBar[];
}

export interface PublicIncident {
  id: number;
  monitorName: string;
  startedAt: number;
  resolvedAt: number | null;
}

export interface PublicStatus {
  title: string;
  overall: OverallStatus;
  generatedAt: number;
  monitors: PublicMonitor[];
  incidents: PublicIncident[];
}

/** Public facts about this deployment (landing page). */
export interface PublicMeta {
  runtime: 'node' | 'cloudflare';
  title: string;
  sourceUrl: string | null;
}

/** Scheduled check volume against this server's limits (dashboard). */
export interface Usage {
  runtime: 'node' | 'cloudflare';
  minIntervalSec: number;
  checksPerDay: number;
  budgetPerDay: number | null;
}

export type LiveEvent =
  | { type: 'check'; monitor: Monitor; check: Check }
  | { type: 'incident'; event: 'opened' | 'resolved'; incident: Incident }
  | { type: 'monitor'; monitor: Monitor }
  | { type: 'monitor-deleted'; id: number };

export interface ApiErrorBody {
  error: { code: string; message: string; fields?: Record<string, string> };
}

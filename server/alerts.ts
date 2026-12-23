import { formatDuration } from '../shared/format.js';
import type { ChannelKind, Incident, Monitor } from '../shared/types.js';
import { describeError } from './checker.js';
import type { Log } from './log.js';
import type { ChannelWithSecret, Store } from './store.js';
import type { HttpTransport } from './transport.js';

export type AlertEvent = 'opened' | 'resolved';

interface AlertContext {
  event: AlertEvent;
  monitor: Pick<Monitor, 'id' | 'name' | 'url'>;
  incident: Incident;
}

const COLORS = { opened: 0xdc2626, resolved: 0x16a34a } as const;

/** Builds the JSON body each channel type expects. */
export function buildPayload(kind: ChannelKind, ctx: AlertContext): Record<string, unknown> {
  const { event, monitor, incident } = ctx;
  const title = event === 'opened' ? `${monitor.name} is DOWN` : `${monitor.name} is back UP`;
  const detail =
    event === 'opened'
      ? `Cause: ${incident.cause}`
      : `Downtime: ${formatDuration((incident.resolvedAt ?? Date.now()) - incident.startedAt)}`;

  switch (kind) {
    case 'discord':
      return {
        username: 'Pulse',
        embeds: [
          {
            title,
            description: detail,
            url: monitor.url,
            color: COLORS[event],
            timestamp: new Date(event === 'opened' ? incident.startedAt : (incident.resolvedAt ?? Date.now())).toISOString(),
          },
        ],
      };
    case 'slack':
      return { text: `${event === 'opened' ? ':red_circle:' : ':large_green_circle:'} *${title}*\n${detail}\n${monitor.url}` };
    case 'webhook':
      return {
        event: `incident.${event}`,
        monitor: { id: monitor.id, name: monitor.name, url: monitor.url },
        incident: {
          id: incident.id,
          startedAt: new Date(incident.startedAt).toISOString(),
          resolvedAt: incident.resolvedAt ? new Date(incident.resolvedAt).toISOString() : null,
          cause: incident.cause,
        },
      };
  }
}

export interface AlerterDeps {
  store: Store;
  allowPrivate: boolean;
  log: Log;
  request: HttpTransport;
  /** Delay before each attempt; length = max attempts. */
  retryDelaysMs?: number[];
  timeoutMs?: number;
}

/**
 * Delivers incident notifications. Delivery is asynchronous (never blocks the
 * check loop), retried with backoff, and idempotent: a (channel, incident,
 * event) row is reserved first, so a duplicate trigger can't double-notify.
 */
export class Alerter {
  private readonly pending = new Set<Promise<void>>();
  private readonly delays: number[];

  constructor(private readonly deps: AlerterDeps) {
    this.delays = deps.retryDelaysMs ?? [0, 2_000, 10_000];
  }

  notify(ctx: AlertContext): void {
    for (const channel of this.deps.store.listChannels()) {
      if (!channel.enabled) continue;
      const deliveryId = this.deps.store.reserveDelivery(channel.id, ctx.incident.id, ctx.event);
      if (deliveryId === null) continue;
      const task = this.deliver(channel, ctx, deliveryId).finally(() => this.pending.delete(task));
      this.pending.add(task);
    }
  }

  /** Sends a sample message so users can verify a channel. Not recorded as a delivery. */
  async sendTest(channel: ChannelWithSecret): Promise<{ ok: boolean; statusCode: number | null; error: string | null }> {
    const now = Date.now();
    const payload = buildPayload(channel.kind, {
      event: 'resolved',
      monitor: { id: 0, name: 'Pulse test alert', url: 'https://example.com' },
      incident: { id: 0, monitorId: 0, monitorName: 'Pulse test alert', startedAt: now - 90_000, resolvedAt: now, cause: 'Test' },
    });
    const r = await this.post(channel.url, payload);
    return r;
  }

  private async deliver(channel: ChannelWithSecret, ctx: AlertContext, deliveryId: number): Promise<void> {
    const payload = buildPayload(channel.kind, ctx);
    let last: { ok: boolean; statusCode: number | null; error: string | null } = { ok: false, statusCode: null, error: null };
    let attempts = 0;
    for (const delay of this.delays) {
      if (delay > 0) await sleep(delay);
      attempts++;
      last = await this.post(channel.url, payload);
      // 4xx (other than 429) means the request itself is wrong; retrying won't help.
      if (last.ok || (last.statusCode !== null && last.statusCode >= 400 && last.statusCode < 500 && last.statusCode !== 429)) break;
    }
    this.deps.store.finishDelivery(deliveryId, {
      status: last.ok ? 'sent' : 'failed',
      attempts,
      responseCode: last.statusCode,
      error: last.error,
    });
    const logFields = { channelId: channel.id, incidentId: ctx.incident.id, event: ctx.event, attempts };
    if (last.ok) this.deps.log.info(logFields, 'alert delivered');
    else this.deps.log.warn({ ...logFields, error: last.error }, 'alert delivery failed');
  }

  private async post(url: string, payload: unknown): Promise<{ ok: boolean; statusCode: number | null; error: string | null }> {
    try {
      const res = await this.deps.request({
        url,
        method: 'POST',
        timeoutMs: this.deps.timeoutMs ?? 10_000,
        allowPrivate: this.deps.allowPrivate,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const ok = res.statusCode >= 200 && res.statusCode < 300;
      return { ok, statusCode: res.statusCode, error: ok ? null : `HTTP ${res.statusCode}` };
    } catch (err) {
      return { ok: false, statusCode: null, error: describeError(err) };
    }
  }

  /** Resolves once every in-progress delivery has finished (used on shutdown and in tests). */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

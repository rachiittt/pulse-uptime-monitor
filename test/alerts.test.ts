import { afterEach, describe, expect, it } from 'vitest';
import { Alerter, buildPayload } from '../server/alerts.js';
import { openDatabase } from '../server/db.js';
import { httpRequest } from '../server/http-client.js';
import { Store } from '../server/store.js';
import { outcome, silentLog, startServer, type TestServer } from './helpers.js';

function setup(serverUrl: string, kind: 'discord' | 'slack' | 'webhook' = 'webhook') {
  const store = new Store(openDatabase(':memory:'));
  const monitor = store.createMonitor({
    name: 'Checkout API',
    url: 'https://shop.example.com/api',
    method: 'GET',
    intervalSec: 60,
    timeoutMs: 5000,
    expectedStatus: '200-399',
    keyword: null,
    failureThreshold: 1,
    isPublic: true,
  });
  const channel = store.createChannel({ name: 'ops', kind, url: `${serverUrl}/hook` });
  const opened = store.recordCheck(monitor.id, outcome(false, { error: 'HTTP 503' }))!.transition!;
  return { store, monitor, channel, incident: opened.incident };
}

describe('Alerter', () => {
  let server: TestServer | null = null;
  afterEach(async () => {
    await server?.close();
    server = null;
  });

  it('delivers a webhook and records it', async () => {
    server = await startServer((_req, res) => res.writeHead(204).end());
    const { store, monitor, incident } = setup(server.url);
    const alerter = new Alerter({ store, request: httpRequest, allowPrivate: true, log: silentLog, retryDelaysMs: [0] });
    alerter.notify({ event: 'opened', monitor, incident });
    await alerter.idle();

    expect(server.requests).toHaveLength(1);
    const body = JSON.parse(server.requests[0]!.body);
    expect(body).toMatchObject({ event: 'incident.opened', monitor: { name: 'Checkout API' }, incident: { cause: 'HTTP 503' } });
    expect(store.listDeliveries(10)[0]).toMatchObject({ status: 'sent', attempts: 1, responseCode: 204, event: 'opened' });
  });

  it('retries server errors with backoff until it succeeds', async () => {
    let n = 0;
    server = await startServer((_req, res) => res.writeHead(++n < 3 ? 500 : 200).end());
    const { store, monitor, incident } = setup(server.url);
    const alerter = new Alerter({ store, request: httpRequest, allowPrivate: true, log: silentLog, retryDelaysMs: [0, 10, 10] });
    alerter.notify({ event: 'opened', monitor, incident });
    await alerter.idle();
    expect(server.requests).toHaveLength(3);
    expect(store.listDeliveries(10)[0]).toMatchObject({ status: 'sent', attempts: 3 });
  });

  it('does not retry a 4xx (the request itself is wrong)', async () => {
    server = await startServer((_req, res) => res.writeHead(404).end());
    const { store, monitor, incident } = setup(server.url);
    const alerter = new Alerter({ store, request: httpRequest, allowPrivate: true, log: silentLog, retryDelaysMs: [0, 10, 10] });
    alerter.notify({ event: 'opened', monitor, incident });
    await alerter.idle();
    expect(server.requests).toHaveLength(1);
    expect(store.listDeliveries(10)[0]).toMatchObject({ status: 'failed', attempts: 1, responseCode: 404, error: 'HTTP 404' });
  });

  it('never notifies the same channel twice for the same event', async () => {
    server = await startServer((_req, res) => res.writeHead(200).end());
    const { store, monitor, incident } = setup(server.url);
    const alerter = new Alerter({ store, request: httpRequest, allowPrivate: true, log: silentLog, retryDelaysMs: [0] });
    alerter.notify({ event: 'opened', monitor, incident });
    alerter.notify({ event: 'opened', monitor, incident });
    await alerter.idle();
    expect(server.requests).toHaveLength(1);
  });

  it('skips disabled channels and refuses private webhook targets by default', async () => {
    server = await startServer((_req, res) => res.writeHead(200).end());
    const { store, monitor, incident, channel } = setup(server.url);
    store.setChannelEnabled(channel.id, false);
    const alerter = new Alerter({ store, request: httpRequest, allowPrivate: false, log: silentLog, retryDelaysMs: [0] });
    alerter.notify({ event: 'opened', monitor, incident });
    await alerter.idle();
    expect(server.requests).toHaveLength(0);

    store.setChannelEnabled(channel.id, true);
    alerter.notify({ event: 'opened', monitor, incident });
    await alerter.idle();
    expect(server.requests).toHaveLength(0);
    expect(store.listDeliveries(10)[0]).toMatchObject({ status: 'failed' });
    expect(store.listDeliveries(10)[0]?.error).toContain('private');
  });

  it('formats Discord and Slack payloads', () => {
    const incident = { id: 1, monitorId: 1, monitorName: 'Web', startedAt: 0, resolvedAt: 125_000, cause: 'HTTP 500' };
    const monitor = { id: 1, name: 'Web', url: 'https://example.com' };
    const discord = buildPayload('discord', { event: 'resolved', monitor, incident }) as { embeds: Array<{ title: string; description: string }> };
    expect(discord.embeds[0]).toMatchObject({ title: 'Web is back UP', description: 'Downtime: 2m 5s' });
    const slack = buildPayload('slack', { event: 'opened', monitor, incident }) as { text: string };
    expect(slack.text).toContain('*Web is DOWN*');
    expect(slack.text).toContain('Cause: HTTP 500');
  });
});

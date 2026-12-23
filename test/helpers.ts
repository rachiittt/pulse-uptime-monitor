import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { pino } from 'pino';
import type { Config } from '../server/config.js';

export const silentLog = pino({ level: 'silent' });

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    env: 'test',
    port: 0,
    host: '127.0.0.1',
    databasePath: ':memory:',
    adminPassword: 'correct-horse-battery',
    cookieSecure: false,
    allowPrivateTargets: false,
    trustProxy: false,
    checkConcurrency: 5,
    minIntervalSec: 20,
    checkBudgetPerDay: null,
    retentionDays: 90,
    statusPageTitle: 'Test Status',
    sourceUrl: null,
    webDist: 'does-not-exist',
    logLevel: 'silent',
    ...overrides,
  };
}

export interface TestServer {
  url: string;
  requests: Array<{ method: string; url: string; body: string }>;
  close: () => Promise<void>;
}

/** A real HTTP server on 127.0.0.1 with a scripted handler. */
export async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void,
): Promise<TestServer> {
  const requests: TestServer['requests'] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      requests.push({ method: req.method ?? '', url: req.url ?? '', body });
      handler(req, res, body);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

export const outcome = (
  ok: boolean,
  extra: Partial<{ statusCode: number | null; latencyMs: number | null; error: string | null; certExpiresAt: number | null }> = {},
) => ({
  ok,
  statusCode: ok ? 200 : 500,
  latencyMs: ok ? 100 : null,
  error: ok ? null : 'HTTP 500',
  certExpiresAt: null,
  ...extra,
});

export interface Injected {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json(): any;
}

/**
 * Fastify-style `inject` over Hono's in-memory `app.request`: no sockets, but the
 * request carries a peer address the way @hono/node-server does.
 */
export async function inject(
  app: { request: (input: string, init?: RequestInit, env?: unknown) => Response | Promise<Response> },
  opts: { method?: string; url: string; payload?: unknown; headers?: Record<string, string>; remoteAddress?: string },
): Promise<Injected> {
  const headers = new Headers(opts.headers);
  let body: string | undefined;
  if (opts.payload !== undefined) {
    body = JSON.stringify(opts.payload);
    headers.set('content-type', 'application/json');
  }
  const res = await app.request(
    `http://pulse.test${opts.url}`,
    { method: opts.method ?? 'GET', headers, body },
    { incoming: { socket: { remoteAddress: opts.remoteAddress ?? '127.0.0.1' } } },
  );
  const text = await res.text();
  const flat: Record<string, string> = {};
  res.headers.forEach((v, k) => (flat[k] = v));
  const cookies = res.headers.getSetCookie();
  if (cookies.length) flat['set-cookie'] = cookies.join(', ');
  return { statusCode: res.status, headers: flat, body: text, json: () => JSON.parse(text) };
}

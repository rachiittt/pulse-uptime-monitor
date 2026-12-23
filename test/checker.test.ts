import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { describeError, parseStatusSpec, runCheck, type CheckTarget } from '../server/checker.js';
import { fetchTransport } from '../server/fetch-transport.js';
import { httpRequest, validateTarget } from '../server/http-client.js';
import { isBlockedAddress } from '../server/netguard.js';
import { startServer, type TestServer } from './helpers.js';

describe('isBlockedAddress (SSRF guard)', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254', // cloud metadata endpoint
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    '::',
    'fe80::1',
    'fd12:3456::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1', // mapped loopback, hex form
    '0:0:0:0:0:ffff:a00:1',
    'not-an-ip',
  ])('blocks %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  // Regression: an IPv4-mapped IPv6 rule once matched *every* IPv4 address.
  it.each(['8.8.8.8', '1.1.1.1', '172.66.147.243', '172.32.0.1', '2606:4700::6810:84e5', '::ffff:8.8.8.8'])(
    'allows public address %s',
    (ip) => {
      expect(isBlockedAddress(ip)).toBe(false);
    },
  );
});

describe('parseStatusSpec', () => {
  it('matches single codes, ranges and lists', () => {
    const ok = parseStatusSpec('200-299, 301,418');
    expect([200, 250, 299, 301, 418].every(ok)).toBe(true);
    expect([199, 300, 302, 500].some(ok)).toBe(false);
  });

  it('rejects malformed specs', () => {
    expect(() => parseStatusSpec('2xx')).toThrow();
    expect(() => parseStatusSpec('200-')).toThrow();
  });
});

// The same probe tests run against both transports: raw sockets (Node) and fetch (Cloudflare).
describe.each([
  ['node:http transport', httpRequest],
  ['fetch transport', fetchTransport],
] as const)('runCheck against a real HTTP server (%s)', (transportName, request) => {
  let server: TestServer;
  beforeAll(async () => {
    server = await startServer((req, res) => {
      if (req.url === '/ok') res.writeHead(200).end('<h1>all good</h1>');
      else if (req.url === '/error') res.writeHead(503).end('down');
      else if (req.url === '/redirect') res.writeHead(301, { location: '/ok' }).end();
      else if (req.url === '/slow') setTimeout(() => res.writeHead(200).end('late'), 1500);
      else res.writeHead(404).end();
    });
  });
  afterAll(() => server.close());

  const target = (path: string, extra: Partial<CheckTarget> = {}): CheckTarget => ({
    url: server.url + path,
    method: 'GET',
    timeoutMs: 5000,
    expectedStatus: '200-399',
    keyword: null,
    ...extra,
  });
  const allow = { allowPrivate: true, request };
  const deny = { allowPrivate: false, request };

  it('passes on 200 and measures latency', async () => {
    const r = await runCheck(target('/ok'), allow);
    expect(r).toMatchObject({ ok: true, statusCode: 200, error: null });
    expect(r.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('fails on an unexpected status with a readable reason', async () => {
    const r = await runCheck(target('/error'), allow);
    expect(r).toMatchObject({ ok: false, statusCode: 503 });
    expect(r.error).toContain('Unexpected HTTP 503');
  });

  it('treats redirects as up by default but respects a strict spec', async () => {
    expect((await runCheck(target('/redirect'), allow)).ok).toBe(true);
    expect((await runCheck(target('/redirect', { expectedStatus: '200' }), allow)).ok).toBe(false);
  });

  it('checks for a keyword in the body', async () => {
    expect((await runCheck(target('/ok', { keyword: 'all good' }), allow)).ok).toBe(true);
    const miss = await runCheck(target('/ok', { keyword: 'maintenance' }), allow);
    expect(miss.ok).toBe(false);
    expect(miss.error).toContain('Keyword "maintenance" not found');
  });

  it('times out slow responses', async () => {
    const r = await runCheck(target('/slow', { timeoutMs: 300 }), allow);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('Timed out after 300ms');
  });

  it('reports connection refused', async () => {
    const closed = await startServer(() => undefined);
    await closed.close(); // a port that was just free: nothing listens there now
    const r = await runCheck({ ...target('/'), url: closed.url }, allow);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Connection refused/);
  });

  it('refuses private targets unless explicitly allowed', async () => {
    const before = server.requests.length;
    const r = await runCheck(target('/ok'), deny);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('private or reserved address');
    expect(server.requests.length).toBe(before); // never connected
  });

  // Only the Node transport resolves DNS itself; on Cloudflare the network cannot reach private ranges.
  it.runIf(transportName === 'node:http transport')('blocks hostnames that resolve to private addresses at connect time', async () => {
    const port = new URL(server.url).port;
    const before = server.requests.length;
    const r = await runCheck({ ...target('/ok'), url: `http://localhost:${port}/ok` }, deny);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('resolves to a private address');
    expect(server.requests.length).toBe(before); // never connected
  });
});

describe('describeError', () => {
  it('unwraps fetch errors to the underlying cause', () => {
    const refused = new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
    expect(describeError(refused)).toBe('Connection refused (ECONNREFUSED)');
    expect(describeError(new TypeError('fetch failed', { cause: new Error('bad port') }))).toBe('fetch failed: bad port');
    expect(describeError(new Error('x'.repeat(400)))).toHaveLength(300);
  });
});

describe('validateTarget', () => {
  it('rejects private IP literals and localhost with guidance', async () => {
    expect(await validateTarget('http://169.254.169.254/latest/meta-data', false)).toContain('ALLOW_PRIVATE_TARGETS');
    expect(await validateTarget('http://localhost:8080', false)).toContain('resolves to a private address');
  });

  it('allows anything when private targets are enabled', async () => {
    expect(await validateTarget('http://localhost:8080', true)).toBeNull();
  });

  it('does not block hosts that fail DNS (they may just be down)', async () => {
    expect(await validateTarget('https://no-such-host.invalid', false)).toBeNull();
  });
});

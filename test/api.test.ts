import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, trustPlatformProxy, type App } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { createServices, type Services } from '../server/services.js';
import type { MonitorDetail, MonitorSummary, PublicStatus } from '../shared/types.js';
import { inject, outcome, silentLog, startServer, testConfig, type TestServer } from './helpers.js';

const CSRF = { 'x-pulse-csrf': '1' };

describe('HTTP API', () => {
  let services: Services;
  let app: App;
  let cookie: string;

  async function boot(overrides = {}) {
    services = await createServices(testConfig(overrides), silentLog, { runCheck: async () => outcome(true) });
    app = await buildApp(services);
    const res = await inject(app, { method: 'POST', url: '/api/auth/login', headers: CSRF, payload: { password: 'correct-horse-battery' } });
    expect(res.statusCode).toBe(200);
    cookie = String(res.headers['set-cookie']).split(';')[0] as string;
  }

  const authed = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
    inject(app, { method, url, payload, headers: { cookie, ...CSRF } });

  beforeEach(() => boot());
  afterEach(async () => {
    await app.close();
    await services.close();
  });

  describe('auth & CSRF', () => {
    it('rejects unauthenticated access to private endpoints', async () => {
      for (const url of ['/api/monitors', '/api/incidents', '/api/channels', '/api/events']) {
        const res = await inject(app, { method: 'GET', url });
        expect(res.statusCode, url).toBe(401);
        expect(res.json()).toMatchObject({ error: { code: 'unauthorized' } });
      }
    });

    it('rejects a forged session cookie', async () => {
      const res = await inject(app, { method: 'GET', url: '/api/monitors', headers: { cookie: 'pulse_session=forged' } });
      expect(res.statusCode).toBe(401);
    });

    it('sets an HttpOnly, SameSite=Strict session cookie', async () => {
      const res = await inject(app, { method: 'POST', url: '/api/auth/login', headers: CSRF, payload: { password: 'correct-horse-battery' } });
      const set = String(res.headers['set-cookie']);
      expect(set).toContain('HttpOnly');
      expect(set).toContain('SameSite=Strict');
    });

    it('rejects a wrong password with a field error', async () => {
      const res = await inject(app, { method: 'POST', url: '/api/auth/login', headers: CSRF, payload: { password: 'nope' } });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.fields.password).toBe('Incorrect password');
    });

    it('rate-limits repeated login attempts', async () => {
      const codes: number[] = [];
      for (let i = 0; i < 12; i++) {
        const res = await inject(app, { method: 'POST', url: '/api/auth/login', headers: CSRF, payload: { password: 'wrong' } });
        codes.push(res.statusCode);
      }
      expect(codes.slice(0, 10).every((c) => c === 401)).toBe(true);
      expect(codes.slice(10)).toEqual([429, 429]);
    });

    it('behind a proxy, a spoofed X-Forwarded-For cannot evade the login rate limit', async () => {
      await app.close();
      await services.close();
      await boot({ trustProxy: true });
      // The client forges the first entry; the proxy appends the real client address.
      const codes: number[] = [];
      for (let i = 0; i < 12; i++) {
        const res = await inject(app, {
          method: 'POST',
          url: '/api/auth/login',
          headers: { ...CSRF, 'x-forwarded-for': `10.0.0.${i}, 203.0.113.7` },
          payload: { password: 'wrong' },
        });
        codes.push(res.statusCode);
      }
      expect(codes.slice(10)).toEqual([429, 429]);
      // A different real client is not affected.
      const other = await inject(app, {
        method: 'POST',
        url: '/api/auth/login',
        headers: { ...CSRF, 'x-forwarded-for': '198.51.100.9' },
        payload: { password: 'wrong' },
      });
      expect(other.statusCode).toBe(401);
    });

    it('trusts only a private immediate peer as the proxy', () => {
      expect(trustPlatformProxy('fdaa:0:1::3', 0)).toBe(true); // platform-internal IPv6
      expect(trustPlatformProxy('172.16.5.4', 0)).toBe(true);
      expect(trustPlatformProxy('203.0.113.7', 1)).toBe(false); // never a second hop
      expect(trustPlatformProxy('8.8.8.8', 0)).toBe(false); // a direct public client can't spoof
      expect(trustPlatformProxy('not-an-ip', 0)).toBe(false);
    });

    it('requires the CSRF header on state-changing requests', async () => {
      const res = await inject(app, { method: 'POST', url: '/api/monitors', headers: { cookie }, payload: { name: 'x', url: 'https://example.com' } });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('csrf');
    });

    it('logout revokes the session server-side', async () => {
      await authed('POST', '/api/auth/logout');
      const res = await inject(app, { method: 'GET', url: '/api/monitors', headers: { cookie } });
      expect(res.statusCode).toBe(401);
    });

    it('rejects malformed JSON and oversized bodies with the usual error shape', async () => {
      const bad = await app.request('http://pulse.test/api/auth/login', { method: 'POST', headers: { ...CSRF, 'content-type': 'application/json' }, body: '{nope' });
      expect(bad.status).toBe(400);
      expect((await bad.json()).error.code).toBe('invalid_json');
      const huge = await authed('POST', '/api/monitors', { name: 'x'.repeat(70_000), url: 'https://1.1.1.1' });
      expect(huge.statusCode).toBe(413);
      expect(huge.json().error.code).toBe('payload_too_large');
    });

    it('exposes only harmless deployment facts publicly', async () => {
      const meta = await inject(app, { url: '/api/meta' });
      expect(meta.json()).toEqual({ runtime: 'node', title: 'Test Status', sourceUrl: null });
      expect((await inject(app, { url: '/api/usage' })).statusCode).toBe(401);
    });

    it('sends security headers', async () => {
      const res = await inject(app, { method: 'GET', url: '/api/health' });
      expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['cache-control']).toBe('no-store');
    });
  });

  describe('monitors', () => {
    it('validates input with per-field messages', async () => {
      const res = await authed('POST', '/api/monitors', { name: '', url: 'ftp://files', intervalSec: 5, expectedStatus: '2xx' });
      expect(res.statusCode).toBe(400);
      expect(Object.keys(res.json().error.fields).sort()).toEqual(['expectedStatus', 'intervalSec', 'name', 'url']);
    });

    it('rejects cross-field mistakes', async () => {
      const res = await authed('POST', '/api/monitors', { name: 'x', url: 'https://1.1.1.1', method: 'HEAD', keyword: 'ok', intervalSec: 20, timeoutMs: 30000 });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.fields).toMatchObject({ keyword: expect.any(String), timeoutMs: expect.any(String) });
    });

    it('refuses private network targets (SSRF)', async () => {
      for (const url of ['http://127.0.0.1:6379', 'http://169.254.169.254/latest/meta-data', 'http://[::1]/', 'http://localhost']) {
        const res = await authed('POST', '/api/monitors', { name: 'internal', url });
        expect(res.statusCode, url).toBe(400);
        expect(res.json().error.fields.url).toContain('ALLOW_PRIVATE_TARGETS');
      }
    });

    it('supports the full create → check → patch → delete lifecycle', async () => {
      const created = await authed('POST', '/api/monitors', { name: 'Cloudflare', url: 'https://1.1.1.1' });
      expect(created.statusCode).toBe(201);
      const id = created.json().id as number;
      expect(created.json()).toMatchObject({ intervalSec: 60, failureThreshold: 2, status: 'pending', isPublic: true });

      const check = await authed('POST', `/api/monitors/${id}/check`);
      expect(check.statusCode).toBe(200);
      expect(check.json().monitor.status).toBe('up');

      const list = (await authed('GET', '/api/monitors')).json() as MonitorSummary[];
      expect(list[0]).toMatchObject({ id, uptime24h: 1, recent: [{ ok: true, latencyMs: 100 }] });

      const detail = (await authed('GET', `/api/monitors/${id}`)).json() as MonitorDetail;
      expect(detail.uptime.h24).toBe(1);
      expect(detail.latencySeries).toHaveLength(96);
      expect(detail.daily).toHaveLength(90);
      expect(detail.recentChecks).toHaveLength(1);

      // PATCH changes only what is sent (zod partial-defaults regression)
      const patched = await authed('PATCH', `/api/monitors/${id}`, { name: 'Cloudflare DNS' });
      expect(patched.json()).toMatchObject({ name: 'Cloudflare DNS', intervalSec: 60, failureThreshold: 2, isPublic: true });

      const paused = await authed('PATCH', `/api/monitors/${id}`, { isPaused: true });
      expect(paused.json().status).toBe('paused');
      expect((await authed('POST', `/api/monitors/${id}/check`)).statusCode).toBe(409);

      expect((await authed('DELETE', `/api/monitors/${id}`)).statusCode).toBe(204);
      expect((await authed('GET', `/api/monitors/${id}`)).statusCode).toBe(404);
      expect((await authed('DELETE', `/api/monitors/${id}`)).statusCode).toBe(404);
    });

    it('enforces the interval floor and the daily check budget', async () => {
      await app.close();
      await services.close();
      await boot({ minIntervalSec: 60, checkBudgetPerDay: 2880 }); // room for two monitors at 60 s
      const create = (name: string, intervalSec: number) => authed('POST', '/api/monitors', { name, url: 'https://1.1.1.1', intervalSec, timeoutMs: 5000 });

      const tooFast = await create('fast', 30);
      expect(tooFast.statusCode).toBe(400);
      expect(tooFast.json().error.fields.intervalSec).toContain('Minimum interval on this server is 60 seconds');

      const a = (await create('a', 60)).json();
      expect((await create('b', 120)).statusCode).toBe(201);
      const over = await create('c', 60);
      expect(over.statusCode).toBe(400);
      expect(over.json().error.fields.intervalSec).toBe(
        'Over the daily check budget (720 of 2,880 checks left). Use an interval of at least 120 seconds.',
      );
      expect((await create('c', 120)).statusCode).toBe(201);

      // Budget is used up: resuming a paused monitor or speeding one up is refused, slowing down is not.
      expect((await authed('PATCH', `/api/monitors/${a.id}`, { isPaused: true })).statusCode).toBe(200);
      expect((await create('d', 60)).statusCode).toBe(201);
      const resume = await authed('PATCH', `/api/monitors/${a.id}`, { isPaused: false });
      expect(resume.statusCode).toBe(400);
      expect(resume.json().error.fields.intervalSec).toContain('used up');
      expect((await authed('PATCH', `/api/monitors/${a.id}`, { name: 'renamed while paused' })).statusCode).toBe(200);

      expect((await authed('GET', '/api/usage')).json()).toEqual({ runtime: 'node', minIntervalSec: 60, checksPerDay: 2880, budgetPerDay: 2880 });
    });

    it('rejects bad ids and unknown monitors cleanly', async () => {
      expect((await authed('GET', '/api/monitors/abc')).statusCode).toBe(400);
      expect((await authed('GET', '/api/monitors/999')).statusCode).toBe(404);
      expect((await authed('PATCH', '/api/monitors/999', { name: 'x' })).statusCode).toBe(404);
    });
  });

  describe('public status page', () => {
    it('shows only public monitors and never leaks URLs or error details', async () => {
      const pub = await authed('POST', '/api/monitors', { name: 'Website', url: 'https://1.1.1.1/secret-path' });
      await authed('POST', '/api/monitors', { name: 'Internal admin', url: 'https://8.8.8.8', isPublic: false });
      const id = pub.json().id as number;
      // fail it twice to open an incident
      services.store.recordCheck(id, outcome(false, { error: 'connect ECONNREFUSED 10.0.0.5:443' }));
      services.store.recordCheck(id, outcome(false, { error: 'connect ECONNREFUSED 10.0.0.5:443' }));

      const res = await inject(app, { method: 'GET', url: '/api/public/status' });
      expect(res.statusCode).toBe(200);
      const body = res.json() as PublicStatus;
      expect(body.monitors.map((m) => m.name)).toEqual(['Website']);
      expect(body.overall).toBe('major_outage');
      expect(body.incidents).toHaveLength(1);
      const raw = res.body;
      expect(raw).not.toContain('secret-path');
      expect(raw).not.toContain('10.0.0.5');
      expect(raw).not.toContain('8.8.8.8');
      expect(res.headers['cache-control']).toContain('max-age');
    });
  });

  describe('alert channels', () => {
    it('never returns the full webhook URL', async () => {
      const res = await authed('POST', '/api/channels', { name: 'ops', kind: 'discord', url: 'https://discord.com/api/webhooks/1/TOP-SECRET-abcd' });
      expect(res.statusCode).toBe(201);
      const list = await authed('GET', '/api/channels');
      expect(list.body).not.toContain('TOP-SECRET');
      expect(list.json()[0]).toMatchObject({ name: 'ops', urlPreview: 'discord.com/…abcd', enabled: true });
    });
  });
});

describe('end to end: real HTTP target → incident → webhook alert', () => {
  let target: TestServer;
  let hook: TestServer;
  let services: Services;
  let app: App;

  afterEach(async () => {
    await app.close();
    await services.close();
    await target.close();
    await hook.close();
  });

  it('detects an outage, alerts, and resolves when the target recovers', async () => {
    let healthy = true;
    target = await startServer((_req, res) => res.writeHead(healthy ? 200 : 503).end(healthy ? 'ok' : 'down'));
    hook = await startServer((_req, res) => res.writeHead(200).end());
    services = await createServices(testConfig({ allowPrivateTargets: true }), silentLog, { alertRetryDelaysMs: [0] });
    app = await buildApp(services);
    const login = await inject(app, { method: 'POST', url: '/api/auth/login', headers: CSRF, payload: { password: 'correct-horse-battery' } });
    const headers = { cookie: String(login.headers['set-cookie']).split(';')[0] as string, ...CSRF };

    await inject(app, { method: 'POST', url: '/api/channels', headers, payload: { name: 'hook', kind: 'webhook', url: `${hook.url}/alerts` } });
    const m = (await inject(app, { method: 'POST', url: '/api/monitors', headers, payload: { name: 'Shop', url: `${target.url}/health`, failureThreshold: 2 } })).json();
    const check = () => inject(app, { method: 'POST', url: `/api/monitors/${m.id}/check`, headers });

    expect((await check()).json().monitor.status).toBe('up');
    healthy = false;
    expect((await check()).json().monitor.status).toBe('up'); // 1 failure: below threshold
    expect((await check()).json().monitor.status).toBe('down'); // 2nd failure: incident
    healthy = true;
    expect((await check()).json().monitor.status).toBe('up');
    await services.alerter.idle();

    const events = hook.requests.map((r) => JSON.parse(r.body).event);
    expect(events).toEqual(['incident.opened', 'incident.resolved']);
    const incidents = (await inject(app, { method: 'GET', url: '/api/incidents', headers })).json();
    expect(incidents).toHaveLength(1);
    expect(incidents[0].cause).toContain('Unexpected HTTP 503');
    expect(incidents[0].resolvedAt).not.toBeNull();
  });
});

describe('config', () => {
  it('fails fast with a readable message when the password is missing or weak', () => {
    expect(() => loadConfig({})).toThrow(/ADMIN_PASSWORD/);
    expect(() => loadConfig({ ADMIN_PASSWORD: 'short' })).toThrow(/at least 8/);
  });

  it('applies defaults and secure cookies in production', () => {
    const c = loadConfig({ ADMIN_PASSWORD: 'long-enough-pw', NODE_ENV: 'production' });
    expect(c).toMatchObject({ port: 3000, cookieSecure: true, allowPrivateTargets: false, checkConcurrency: 20 });
  });
});

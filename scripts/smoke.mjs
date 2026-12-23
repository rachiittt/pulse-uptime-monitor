// End-to-end smoke test against a running Pulse (Node, `wrangler dev`, or production).
//   PULSE_PASSWORD=... node scripts/smoke.mjs http://127.0.0.1:3000
// Creates one temporary monitor (https://example.com), exercises the API and the
// live stream, then deletes it. Exits non-zero on the first failure.
const base = (process.argv[2] ?? 'http://127.0.0.1:3000').replace(/\/$/, '');
const password = process.env.PULSE_PASSWORD;
if (!password) {
  console.error('Set PULSE_PASSWORD to the admin password.');
  process.exit(2);
}

const CSRF = { 'x-pulse-csrf': '1', 'content-type': 'application/json' };
let cookie = '';
let failures = 0;

async function call(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { ...CSRF, ...(cookie ? { cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // not JSON
  }
  return { status: res.status, headers: res.headers, json, text };
}

function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures++;
}

const health = await call('GET', '/api/health');
check('health', health.status === 200 && health.json?.status === 'ok', `runtime=${health.json?.runtime}`);
check('security headers on API', (health.headers.get('content-security-policy') ?? '').includes("frame-ancestors 'none'"));

const page = await fetch(`${base}/status`);
const html = await page.text();
check('UI served for client-side routes', page.status === 200 && html.includes('<div id="root">'));
check('security headers on UI', (page.headers.get('content-security-policy') ?? '').includes("default-src 'self'"));

check('private API needs login', (await call('GET', '/api/monitors')).status === 401);
check('CSRF header required', (await fetch(`${base}/api/auth/login`, { method: 'POST', body: '{}' })).status === 403);
check('wrong password refused', (await call('POST', '/api/auth/login', { password: 'definitely-wrong' })).status === 401);

const login = await call('POST', '/api/auth/login', { password });
cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
check('login', login.status === 200 && cookie.startsWith('pulse_session='));

const usage = await call('GET', '/api/usage');
check('usage', usage.status === 200, JSON.stringify(usage.json));
const floor = usage.json?.minIntervalSec ?? 20;

const ssrf = await call('POST', '/api/monitors', { name: 'metadata', url: 'http://169.254.169.254/latest/meta-data' });
check('SSRF target refused', ssrf.status === 400 && /private or reserved/.test(ssrf.json?.error?.fields?.url ?? ''));

if (floor > 20) {
  const fast = await call('POST', '/api/monitors', { name: 'too fast', url: 'https://example.com', intervalSec: floor - 1, timeoutMs: 5000 });
  check('interval floor enforced', fast.status === 400, fast.json?.error?.fields?.intervalSec);
}

const created = await call('POST', '/api/monitors', { name: `smoke ${Date.now()}`, url: 'https://example.com', intervalSec: Math.max(300, floor), timeoutMs: 10000 });
check('create monitor', created.status === 201, `id=${created.json?.id}`);
const id = created.json?.id;

// Open the live stream, trigger a check, and expect the check event to arrive.
const controller = new AbortController();
const events = fetch(`${base}/api/events`, { headers: { cookie }, signal: controller.signal }).then(async (res) => {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return buf;
    buf += decoder.decode(value, { stream: true });
    if (buf.includes('event: check')) return buf;
  }
});
await new Promise((r) => setTimeout(r, 500));
// A new monitor is checked right away by the scheduler, so "Check now" may report busy at first.
let run = await call('POST', `/api/monitors/${id}/check`);
for (let i = 0; i < 5 && run.status === 409; i++) {
  await new Promise((r) => setTimeout(r, 1500));
  run = await call('POST', `/api/monitors/${id}/check`);
}
check('check now', run.status === 200 && run.json?.check, `http=${run.status} monitor=${run.json?.monitor?.status} latency=${run.json?.check?.latencyMs}ms`);
const timeout = new Promise((r) => setTimeout(() => r('timeout'), 10_000));
const stream = await Promise.race([events, timeout]);
controller.abort();
check('live event over SSE', typeof stream === 'string' && stream.includes('event: check'));

const detail = await call('GET', `/api/monitors/${id}`);
check('monitor detail', detail.status === 200 && detail.json?.daily?.length === 90 && detail.json?.uptime?.h24 !== undefined, `uptime24h=${detail.json?.uptime?.h24}`);

const pub = await call('GET', '/api/public/status');
check('public status page data', pub.status === 200 && Array.isArray(pub.json?.monitors));
check('public page hides URLs', !pub.text.includes('example.com'));

check('delete monitor', (await call('DELETE', `/api/monitors/${id}`)).status === 204);
check('logout', (await call('POST', '/api/auth/logout')).status === 200);

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);

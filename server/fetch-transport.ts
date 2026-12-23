import { assertTargetAllowed } from './netguard.js';
import { DEFAULT_MAX_BODY, USER_AGENT, type HttpTransport } from './transport.js';

/**
 * Transport built on the standard `fetch`, for Cloudflare Workers.
 *
 * Differences from the Node transport, by design of the platform:
 * - SSRF: IP literals are still checked here, but hostnames are not resolved.
 *   Workers egress through Cloudflare's network, which cannot reach private
 *   networks, loopback or cloud metadata endpoints in the first place.
 * - TLS certificate details are not exposed by fetch, so `certExpiresAt` is null.
 * - Latency is time to response headers, like the Node transport.
 *
 * Do not use this on Node without another SSRF guard: Node's fetch will happily
 * connect to localhost.
 */
export const fetchTransport: HttpTransport = async (req) => {
  assertTargetAllowed(req.url, req.allowPrivate);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), req.timeoutMs);
  const started = performance.now();
  try {
    const res = await fetch(req.url, {
      method: req.method,
      headers: { 'user-agent': USER_AGENT, accept: '*/*', ...req.headers },
      body: req.body,
      redirect: 'manual', // a redirect is a result to judge, not something to follow
      signal: controller.signal,
    });
    const latencyMs = Math.round(performance.now() - started);
    let body: string | null = null;
    if (req.readBody && req.method !== 'HEAD') body = await readCapped(res, req.maxBodyBytes ?? DEFAULT_MAX_BODY);
    else await res.body?.cancel();
    return { statusCode: res.status, latencyMs, body, certExpiresAt: null };
  } catch (err) {
    if (controller.signal.aborted) {
      throw Object.assign(new Error(`Timed out after ${req.timeoutMs}ms`), { code: 'ETIMEDOUT' });
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
};

async function readCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const room = maxBytes - size;
    size += value.byteLength;
    if (value.byteLength >= room) {
      text += decoder.decode(value.subarray(0, room));
      await reader.cancel();
      break;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

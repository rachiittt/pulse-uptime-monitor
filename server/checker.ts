import type { Monitor } from '../shared/types.js';
import type { HttpTransport } from './transport.js';

export interface CheckOutcome {
  ok: boolean;
  statusCode: number | null;
  latencyMs: number | null;
  error: string | null;
  certExpiresAt: number | null;
}

export type CheckTarget = Pick<Monitor, 'url' | 'method' | 'timeoutMs' | 'expectedStatus' | 'keyword'>;

export const STATUS_SPEC_PATTERN = /^\d{3}(-\d{3})?(\s*,\s*\d{3}(-\d{3})?)*$/;

/** "200-299, 301" -> predicate. Throws on malformed specs (validated at the API boundary). */
export function parseStatusSpec(spec: string): (code: number) => boolean {
  if (!STATUS_SPEC_PATTERN.test(spec.trim())) throw new Error(`Invalid status spec: ${spec}`);
  const ranges = spec.split(',').map((part) => {
    const [lo, hi] = part.trim().split('-').map(Number);
    return [lo ?? 0, hi ?? lo ?? 0] as const;
  });
  return (code) => ranges.some(([lo, hi]) => code >= lo && code <= hi);
}

const ERROR_MESSAGES: Record<string, string> = {
  ENOTFOUND: 'DNS lookup failed',
  EAI_AGAIN: 'DNS lookup timed out',
  ECONNREFUSED: 'Connection refused',
  ECONNRESET: 'Connection reset by server',
  EHOSTUNREACH: 'Host unreachable',
  ENETUNREACH: 'Network unreachable',
  CERT_HAS_EXPIRED: 'TLS certificate has expired',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'TLS certificate is self-signed',
  SELF_SIGNED_CERT_IN_CHAIN: 'TLS certificate chain is self-signed',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'TLS certificate could not be verified',
  ERR_TLS_CERT_ALTNAME_INVALID: 'TLS certificate does not match the hostname',
};

export function describeError(err: unknown): string {
  // fetch wraps the socket error: TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }).
  const outer = err as { code?: string; message?: string; cause?: { code?: string; message?: string } };
  const e = !outer.code && outer.cause?.code ? outer.cause : outer;
  const known = e.code ? ERROR_MESSAGES[e.code] : undefined;
  if (known) return `${known} (${e.code})`;
  const base = e.message || String(err);
  const detail = e === outer && outer.cause?.message && outer.cause.message !== base ? `: ${outer.cause.message}` : '';
  const message = `${base}${detail}`.replace(/\s+/g, ' ').trim();
  return message.length > 300 ? `${message.slice(0, 297)}...` : message;
}

/** Runs one probe. Never throws: every failure becomes a failed CheckOutcome. */
export async function runCheck(
  target: CheckTarget,
  opts: { allowPrivate: boolean; request: HttpTransport },
): Promise<CheckOutcome> {
  try {
    const needsBody = target.keyword !== null && target.method === 'GET';
    const res = await opts.request({
      url: target.url,
      method: target.method,
      timeoutMs: target.timeoutMs,
      allowPrivate: opts.allowPrivate,
      readBody: needsBody,
    });
    const base = { statusCode: res.statusCode, latencyMs: res.latencyMs, certExpiresAt: res.certExpiresAt };
    if (!parseStatusSpec(target.expectedStatus)(res.statusCode)) {
      return { ...base, ok: false, error: `Unexpected HTTP ${res.statusCode} (expected ${target.expectedStatus})` };
    }
    if (needsBody && !(res.body ?? '').includes(target.keyword as string)) {
      return { ...base, ok: false, error: `Keyword "${target.keyword}" not found in response` };
    }
    return { ...base, ok: true, error: null };
  } catch (err) {
    return { ok: false, statusCode: null, latencyMs: null, error: describeError(err), certExpiresAt: null };
  }
}

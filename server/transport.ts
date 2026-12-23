/**
 * How the core makes outbound HTTP requests (probes and alert webhooks).
 * Node uses `httpRequest` (http-client.ts: raw sockets, DNS-level SSRF guard,
 * TLS certificate details); Cloudflare uses `fetchTransport`
 * (fetch-transport.ts).
 */
export interface HttpRequest {
  url: string;
  method: 'GET' | 'HEAD' | 'POST';
  timeoutMs: number;
  /** When false (default), refuse to connect to private / loopback addresses. */
  allowPrivate: boolean;
  headers?: Record<string, string>;
  body?: string;
  /** Read and return the response body (capped at maxBodyBytes). */
  readBody?: boolean;
  maxBodyBytes?: number;
}

export interface HttpResponse {
  statusCode: number;
  /** Time to response headers, in ms. */
  latencyMs: number;
  body: string | null;
  /** Expiry of the server's TLS certificate (https only, when the runtime exposes it). */
  certExpiresAt: number | null;
}

export type HttpTransport = (req: HttpRequest) => Promise<HttpResponse>;

export const USER_AGENT = 'PulseMonitor/0.2 (+uptime check)';
export const DEFAULT_MAX_BODY = 1_000_000;

import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import type { TLSSocket } from 'node:tls';
import {
  assertTargetAllowed,
  BlockedTargetError,
  isBlockedAddress,
  validateTarget as validateTargetWith,
} from './netguard.js';
import { DEFAULT_MAX_BODY, USER_AGENT, type HttpRequest, type HttpResponse } from './transport.js';

export type { HttpRequest, HttpResponse } from './transport.js';

/**
 * DNS lookup that rejects hostnames resolving to a blocked address. It runs at
 * connect time, so the address we validate is the address we connect to.
 */
const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { family: options.family, hints: options.hints, all: true }, (err, addresses) => {
    if (err) {
      callback(err, '', 0);
      return;
    }
    const first = addresses[0];
    if (!first) {
      callback(Object.assign(new Error(`No addresses for ${hostname}`), { code: 'ENOTFOUND' }), '', 0);
      return;
    }
    const bad = addresses.find((a) => isBlockedAddress(a.address));
    if (bad) {
      callback(new BlockedTargetError(`${hostname} resolves to a private address (${bad.address})`), '', 0);
      return;
    }
    if (options.all) callback(null, addresses);
    else callback(null, first.address, first.family);
  });
};

/** Node transport: raw sockets, DNS-level SSRF guard, TLS certificate expiry. */
export function httpRequest(req: HttpRequest): Promise<HttpResponse> {
  let url: URL;
  try {
    url = assertTargetAllowed(req.url, req.allowPrivate);
  } catch (err) {
    return Promise.reject(err);
  }
  const isHttps = url.protocol === 'https:';
  const client = isHttps ? https : http;
  const maxBody = req.maxBodyBytes ?? DEFAULT_MAX_BODY;

  return new Promise<HttpResponse>((resolve, reject) => {
    const started = performance.now();
    let certExpiresAt: number | null = null;
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const outgoing = client.request(
      url,
      {
        method: req.method,
        headers: { 'user-agent': USER_AGENT, accept: '*/*', ...req.headers },
        lookup: req.allowPrivate ? undefined : guardedLookup,
        agent: false, // fresh connection per check: honest latency, and TLS details every time
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        const latencyMs = Math.round(performance.now() - started);
        const done = (body: string | null) =>
          settle(() => resolve({ statusCode, latencyMs, body, certExpiresAt }));

        if (!req.readBody || req.method === 'HEAD') {
          done(null);
          res.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBody) {
            chunks.push(chunk.subarray(0, chunk.length - (size - maxBody)));
            done(Buffer.concat(chunks).toString('utf8'));
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => done(Buffer.concat(chunks).toString('utf8')));
        res.on('error', (err) => settle(() => reject(err)));
        res.on('close', () => settle(() => reject(new Error('Connection closed before the response finished'))));
      },
    );

    const timer = setTimeout(() => {
      const err = Object.assign(new Error(`Timed out after ${req.timeoutMs}ms`), { code: 'ETIMEDOUT' });
      settle(() => reject(err));
      outgoing.destroy(err);
    }, req.timeoutMs);

    if (isHttps) {
      outgoing.once('socket', (socket) => {
        socket.once('secureConnect', () => {
          const cert = (socket as TLSSocket).getPeerCertificate();
          const expires = cert?.valid_to ? Date.parse(cert.valid_to) : NaN;
          if (Number.isFinite(expires)) certExpiresAt = expires;
        });
      });
    }

    outgoing.on('error', (err) => settle(() => reject(err)));
    if (req.body !== undefined) outgoing.write(req.body);
    outgoing.end();
  });
}

/** Node: validates the URL and also resolves hostnames to catch private targets early. */
export function validateTarget(rawUrl: string, allowPrivate: boolean): Promise<string | null> {
  return validateTargetWith(rawUrl, allowPrivate, async (host) =>
    (await dns.promises.lookup(host, { all: true })).map((a) => a.address),
  );
}

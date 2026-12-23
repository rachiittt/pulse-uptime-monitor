import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { Store } from './store.js';

const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;

export const SESSION_COOKIE = 'pulse_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

/**
 * Single-admin authentication.
 * - The configured password is held only as a salted scrypt hash and compared in constant time.
 * - Sessions are random 256-bit tokens; only their SHA-256 is stored, so a
 *   leaked database can't be used to log in, and logout really revokes.
 */
export class Auth {
  private constructor(
    private readonly store: Store,
    private readonly salt: Buffer,
    private readonly passwordHash: Buffer,
    private readonly secureCookies: boolean,
  ) {}

  static async create(store: Store, password: string, secureCookies: boolean): Promise<Auth> {
    const salt = randomBytes(16);
    return new Auth(store, salt, await scryptAsync(password, salt, 64), secureCookies);
  }

  async verifyPassword(input: string): Promise<boolean> {
    const candidate = await scryptAsync(input, this.salt, 64);
    return timingSafeEqual(candidate, this.passwordHash);
  }

  startSession(now = Date.now()): { token: string; cookie: string } {
    const token = randomBytes(32).toString('base64url');
    this.store.createSession(hashToken(token), now + SESSION_TTL_MS);
    return { token, cookie: this.cookie(token, SESSION_TTL_MS / 1000) };
  }

  isValid(token: string | undefined, now = Date.now()): boolean {
    return !!token && this.store.isSessionValid(hashToken(token), now);
  }

  endSession(token: string | undefined): string {
    if (token) this.store.deleteSession(hashToken(token));
    return this.cookie('', 0);
  }

  private cookie(value: string, maxAgeSec: number): string {
    const parts = [`${SESSION_COOKIE}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAgeSec}`];
    if (this.secureCookies) parts.push('Secure');
    return parts.join('; ');
  }
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

/** Fixed-window limiter keyed by e.g. client IP. In-memory: fine for a single instance. */
export class RateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  hit(key: string, now = Date.now()): { allowed: boolean; retryAfterSec: number } {
    if (this.hits.size > 10_000) {
      for (const [k, v] of this.hits) if (v.resetAt <= now) this.hits.delete(k);
    }
    let entry = this.hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + this.windowMs };
      this.hits.set(key, entry);
    }
    entry.count++;
    return { allowed: entry.count <= this.limit, retryAfterSec: Math.ceil((entry.resetAt - now) / 1000) };
  }

  reset(key: string): void {
    this.hits.delete(key);
  }
}

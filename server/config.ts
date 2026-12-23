import { z } from 'zod';

const bool = z.enum(['true', 'false']).transform((v) => v === 'true');

const envSchema = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().min(1).default('127.0.0.1'),
  DATABASE_PATH: z.string().min(1).default('data/pulse.db'),
  ADMIN_PASSWORD: z.string({ error: 'is required' }).min(8, 'must be at least 8 characters'),
  COOKIE_SECURE: bool.optional(),
  ALLOW_PRIVATE_TARGETS: bool.default(false),
  TRUST_PROXY: bool.default(false),
  CHECK_CONCURRENCY: z.coerce.number().int().min(1).max(500).default(20),
  MIN_INTERVAL_SEC: z.coerce.number().int().min(20).max(3600).default(20),
  CHECK_BUDGET_PER_DAY: z.coerce.number().int().min(24).optional(),
  RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(90),
  STATUS_PAGE_TITLE: z.string().trim().min(1).max(80).default('System Status'),
  SOURCE_URL: z.url({ protocol: /^https?$/, error: 'must be an http(s) URL' }).optional(),
  WEB_DIST: z.string().min(1).default('dist/web'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export interface Config {
  env: string;
  port: number;
  host: string;
  databasePath: string;
  adminPassword: string;
  cookieSecure: boolean;
  allowPrivateTargets: boolean;
  trustProxy: boolean;
  checkConcurrency: number;
  /** Shortest interval a monitor may use. */
  minIntervalSec: number;
  /** Cap on scheduled checks per day across all active monitors (null = unlimited). */
  checkBudgetPerDay: number | null;
  retentionDays: number;
  statusPageTitle: string;
  /** Link to the source code, shown on the landing page. */
  sourceUrl: string | null;
  webDist: string;
  logLevel: string;
}

/** Validates the environment once at startup and fails with a readable message. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid configuration (see .env.example):\n${lines.join('\n')}`);
  }
  const e = parsed.data;
  return {
    env: e.NODE_ENV,
    port: e.PORT,
    host: e.HOST,
    databasePath: e.DATABASE_PATH,
    adminPassword: e.ADMIN_PASSWORD,
    cookieSecure: e.COOKIE_SECURE ?? e.NODE_ENV === 'production',
    allowPrivateTargets: e.ALLOW_PRIVATE_TARGETS,
    trustProxy: e.TRUST_PROXY,
    checkConcurrency: e.CHECK_CONCURRENCY,
    minIntervalSec: e.MIN_INTERVAL_SEC,
    checkBudgetPerDay: e.CHECK_BUDGET_PER_DAY ?? null,
    retentionDays: e.RETENTION_DAYS,
    statusPageTitle: e.STATUS_PAGE_TITLE,
    sourceUrl: e.SOURCE_URL ?? null,
    webDist: e.WEB_DIST,
    logLevel: e.LOG_LEVEL,
  };
}

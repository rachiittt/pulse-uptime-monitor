import { z } from 'zod';
import { STATUS_SPEC_PATTERN } from './checker.js';

export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly fields?: Record<string, string>,
  ) {
    super(message);
  }
}

/** Parses input with a zod schema, turning failures into a 400 with per-field messages. */
export function parse<T extends z.ZodType>(schema: T, data: unknown): z.output<T> {
  const result = schema.safeParse(data);
  if (result.success) return result.data;
  const fields: Record<string, string> = {};
  for (const issue of result.error.issues) {
    const key = issue.path.join('.') || '_';
    fields[key] ??= issue.message;
  }
  throw new HttpError(400, 'validation_error', 'Some fields are invalid', fields);
}

const httpUrl = z
  .string()
  .trim()
  .min(1, 'URL is required')
  .max(2048)
  .refine((v) => {
    try {
      const u = new URL(v);
      return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname.length > 0;
    } catch {
      return false;
    }
  }, 'Enter a full URL starting with http:// or https://');

const fields = {
  name: z.string().trim().min(1, 'Name is required').max(100, 'Keep the name under 100 characters'),
  url: httpUrl,
  method: z.enum(['GET', 'HEAD']),
  intervalSec: z.number().int().min(20, 'Minimum interval is 20 seconds').max(3600, 'Maximum interval is 1 hour'),
  timeoutMs: z.number().int().min(1000, 'Minimum timeout is 1 second').max(30000, 'Maximum timeout is 30 seconds'),
  expectedStatus: z.string().trim().regex(STATUS_SPEC_PATTERN, 'Use codes or ranges, e.g. 200-299,301'),
  keyword: z.string().trim().max(200, 'Keep the keyword under 200 characters').nullable(),
  failureThreshold: z.number().int().min(1).max(10),
  isPublic: z.boolean(),
};

// Create and patch are separate schemas on purpose: zod applies defaults even
// inside .partial(), which would silently reset fields on every PATCH.
export const createMonitorSchema = z.object({
  name: fields.name,
  url: fields.url,
  method: fields.method.default('GET'),
  intervalSec: fields.intervalSec.default(60),
  timeoutMs: fields.timeoutMs.default(10_000),
  expectedStatus: fields.expectedStatus.default('200-399'),
  keyword: fields.keyword.optional(),
  failureThreshold: fields.failureThreshold.default(2),
  isPublic: fields.isPublic.default(true),
});

export const patchMonitorSchema = z.object(fields).partial().extend({ isPaused: z.boolean().optional() });

/** Rules that span fields; checked on the merged monitor for both create and patch. */
export function monitorComboErrors(m: { method: string; keyword: string | null; timeoutMs: number; intervalSec: number }): Record<string, string> | null {
  const errors: Record<string, string> = {};
  if (m.keyword && m.method === 'HEAD') errors.keyword = 'Keyword checks need the GET method (HEAD has no body)';
  if (m.timeoutMs > m.intervalSec * 1000) errors.timeoutMs = 'Timeout must be shorter than the check interval';
  return Object.keys(errors).length ? errors : null;
}

export const channelSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(100),
  kind: z.enum(['discord', 'slack', 'webhook']),
  url: httpUrl,
});

export const channelPatchSchema = z.object({ enabled: z.boolean() });

export const loginSchema = z.object({ password: z.string().min(1, 'Password is required').max(200) });

export const idParams = z.object({ id: z.coerce.number().int().positive() });

export const limitQuery = (max: number, fallback: number) =>
  z.object({ limit: z.coerce.number().int().min(1).max(max).default(fallback) });

export const incidentsQuery = z.object({
  status: z.enum(['open', 'all']).default('all'),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const SECONDS_PER_DAY = 86_400;

/** Scheduled checks per day for one monitor. */
export const checksPerDay = (intervalSec: number) => SECONDS_PER_DAY / intervalSec;

/**
 * Null if a monitor at `intervalSec` fits in the daily check budget given what
 * other active monitors already use; otherwise a message that says what would fit.
 */
export function budgetError(budgetPerDay: number, usedPerDay: number, intervalSec: number): string | null {
  if (usedPerDay + checksPerDay(intervalSec) <= budgetPerDay + 1e-9) return null;
  const left = Math.floor(budgetPerDay - usedPerDay);
  const fits = left > 0 ? Math.ceil(SECONDS_PER_DAY / left) : null;
  if (fits === null || fits > 3600) {
    return `The daily check budget (${budgetPerDay.toLocaleString('en-US')} checks) is used up. Pause a monitor or lengthen intervals.`;
  }
  return `Over the daily check budget (${left.toLocaleString('en-US')} of ${budgetPerDay.toLocaleString('en-US')} checks left). Use an interval of at least ${fits} seconds.`;
}

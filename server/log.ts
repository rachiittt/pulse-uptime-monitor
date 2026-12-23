/**
 * The logging surface the core needs. pino satisfies it on Node; on
 * Cloudflare, `consoleLog` writes the same structured JSON lines, which show
 * up in `wrangler tail` and the Workers dashboard.
 */
export interface LogFn {
  (msg: string): void;
  (obj: Record<string, unknown>, msg?: string): void;
}

export interface Log {
  debug: LogFn;
  info: LogFn;
  warn: LogFn;
  error: LogFn;
}

const LEVELS = ['debug', 'info', 'warn', 'error'] as const;

export function consoleLog(minLevel: string = 'info'): Log {
  const min = Math.max(0, LEVELS.indexOf(minLevel as (typeof LEVELS)[number]));
  const make = (level: (typeof LEVELS)[number]): LogFn =>
    ((objOrMsg: Record<string, unknown> | string, msg?: string) => {
      if (LEVELS.indexOf(level) < min) return;
      const fields = typeof objOrMsg === 'string' ? { msg: objOrMsg } : { ...serialize(objOrMsg), msg };
      const line = JSON.stringify({ level, time: Date.now(), ...fields });
      if (level === 'error') console.error(line);
      else if (level === 'warn') console.warn(line);
      else console.log(line);
    }) as LogFn;
  return { debug: make('debug'), info: make('info'), warn: make('warn'), error: make('error') };
}

function serialize(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) out[k] = v instanceof Error ? { message: v.message, stack: v.stack } : v;
  return out;
}

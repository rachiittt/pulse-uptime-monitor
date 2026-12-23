/**
 * The small, synchronous slice of the better-sqlite3 API that the store uses.
 * better-sqlite3 satisfies it directly on Node; on Cloudflare, a Durable
 * Object's built-in SQLite is wrapped to match (see edge/do-sql.ts). Keeping
 * the interface this narrow is what lets one Store run on both runtimes.
 */
export interface SqlStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): { changes: number };
  /** Return only the first column of each row. */
  pluck(toggle?: boolean): SqlStatement;
}

export interface SqlDatabase {
  prepare(sql: string): SqlStatement;
  exec(sql: string): unknown;
  transaction<T>(fn: () => T): () => T;
}

const NAMED_PARAM = /@([A-Za-z_][A-Za-z0-9_]*)/g;

/**
 * Turns better-sqlite3 style arguments into positional bindings: `(@a, @b)`
 * with `{ a, b }` becomes `(?, ?)` with `[a, b]`; positional arguments pass
 * through. Used by drivers that only understand `?`.
 */
export function toPositional(sql: string, params: unknown[]): { sql: string; values: unknown[] } {
  const [first] = params;
  const named = params.length === 1 && first !== null && typeof first === 'object' && !Array.isArray(first);
  if (!named) return { sql, values: params };
  const bag = first as Record<string, unknown>;
  const values: unknown[] = [];
  const out = sql.replace(NAMED_PARAM, (_m, name: string) => {
    if (!(name in bag)) throw new Error(`Missing value for SQL parameter @${name}`);
    values.push(bag[name]);
    return '?';
  });
  return { sql: out, values };
}

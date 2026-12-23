import { toPositional, type SqlDatabase, type SqlStatement } from '../server/sql.js';

/**
 * Adapts a Durable Object's built-in SQLite (synchronous, `?` bindings only)
 * to the better-sqlite3 subset the Store is written against.
 *
 * Notes from probing the runtime:
 * - every JS number is bound as REAL; INTEGER columns still store integers and
 *   LIMIT/OFFSET accept them, and the one division on bound parameters uses CAST;
 * - `BEGIN`/`PRAGMA user_version` are not allowed, so transactions go through
 *   `transactionSync` and migrations are tracked in a table (see schema.ts);
 * - foreign keys (and ON DELETE CASCADE) are enforced.
 */
export function durableObjectSql(storage: DurableObjectStorage): SqlDatabase {
  const { sql } = storage;

  const statement = (query: string, pluck: boolean): SqlStatement => {
    const run = (params: unknown[]) => {
      const { sql: q, values } = toPositional(query, params);
      return sql.exec(q, ...(values as SqlStorageValue[]));
    };
    return {
      get: (...params) => {
        const cursor = run(params);
        const row = pluck ? cursor.raw().next() : cursor.next();
        if (row.done) return undefined;
        return pluck ? (row.value as SqlStorageValue[])[0] : row.value;
      },
      all: (...params) => {
        const cursor = run(params);
        return pluck ? Array.from(cursor.raw(), (r) => r[0]) : cursor.toArray();
      },
      run: (...params) => {
        run(params).toArray();
        const changes = sql.exec<{ n: number }>('SELECT changes() AS n').one().n;
        return { changes };
      },
      pluck: (toggle = true) => statement(query, toggle),
    };
  };

  return {
    prepare: (query) => statement(query, false),
    exec: (query) => sql.exec(query).toArray(),
    transaction: (fn) => () => storage.transactionSync(fn),
  };
}

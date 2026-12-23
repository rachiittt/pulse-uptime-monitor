import type { Config } from './config.js';
import { createCore, type ServiceOverrides, type Services } from './core.js';
import { openDatabase } from './db.js';
import { httpRequest, validateTarget } from './http-client.js';
import type { Log } from './log.js';

export { EventBus, type ServiceOverrides, type Services } from './core.js';

/** Node composition: SQLite file via better-sqlite3, raw-socket HTTP with the DNS-level SSRF guard. */
export async function createServices(config: Config, log: Log, overrides: ServiceOverrides = {}): Promise<Services> {
  const db = openDatabase(config.databasePath);
  return createCore({
    runtime: 'node',
    config,
    log,
    db,
    request: httpRequest,
    validateTarget,
    overrides,
    onClose: () => db.close(),
  });
}

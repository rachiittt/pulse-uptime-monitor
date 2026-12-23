import { existsSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import type { MiddlewareHandler } from 'hono';
import { pino } from 'pino';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createServices } from './services.js';

const DAY = 86_400_000;

/** Loads ./.env into process.env if present (real environment variables win). */
function loadDotEnv(path = '.env'): void {
  if (existsSync(path)) process.loadEnvFile(path);
}

async function main(): Promise<void> {
  loadDotEnv();
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }

  const log = pino({ level: config.logLevel });
  if (config.allowPrivateTargets) log.warn('ALLOW_PRIVATE_TARGETS=true: monitors may reach private network addresses');

  const services = await createServices(config, log);
  const app = buildApp(services, { web: nodeWeb(config.webDist) });

  // Retention, four times a day.
  const prune = () => {
    const counts = services.prune();
    if (counts.checks || counts.rollups || counts.sessions) log.info(counts, 'pruned old data');
  };
  prune();
  const pruneTimer = setInterval(prune, DAY / 4);

  const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
    log.info({ port: info.port, host: config.host }, 'listening');
  });
  services.scheduler.start();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, 'shutting down');
    clearInterval(pruneTimer);
    try {
      await app.close();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      await services.close();
      process.exit(0);
    } catch (err) {
      log.error({ err }, 'error during shutdown');
      process.exit(1);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

/** Serves the built UI, if present: hashed assets cached forever, SPA routes fall back to index.html. */
function nodeWeb(webDist: string) {
  const root = resolve(webDist);
  const indexPath = join(root, 'index.html');
  if (!existsSync(indexPath)) return undefined;
  const assets = serveStatic({
    root: relative(process.cwd(), root) || '.',
    onFound: (path, c) => {
      if (path.includes('/assets/')) c.header('cache-control', 'public, max-age=31536000, immutable');
    },
  });
  return {
    indexHtml: readFileSync(indexPath, 'utf8'),
    // `_headers` is Cloudflare's config file for static assets; never serve it as content.
    assets: ((c, next) => (c.req.path.startsWith('/_') ? next() : assets(c, next))) as MiddlewareHandler,
  };
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});

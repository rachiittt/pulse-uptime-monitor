// Writes dist/web/_headers so Cloudflare serves the UI with the same security
// headers the API sends (one source of truth: SECURITY_HEADERS in server/app.ts).
// The Node server ignores this file.
import { writeFileSync } from 'node:fs';
import { SECURITY_HEADERS } from '../server/app.js';

const lines = [
  '/*',
  ...Object.entries(SECURITY_HEADERS).map(([name, value]) => `  ${name}: ${value}`),
  '/assets/*',
  '  cache-control: public, max-age=31536000, immutable',
];
writeFileSync('dist/web/_headers', `${lines.join('\n')}\n`);
console.log('wrote dist/web/_headers');

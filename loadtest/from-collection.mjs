// Builds loadtest/endpoints.json from a Postman collection, reusing the dashboard's own parser,
// so the spike test hits the same routes the dashboard knows about.
//
// Usage:
//   node loadtest/from-collection.mjs <collection.json> --base https://api.example.com/api
//   node loadtest/from-collection.mjs <collection.json> --base https://api.example.com --writes
//
// GET only by default. --writes also includes POST/PUT/PATCH/DELETE — do NOT point those at real
// OTP, SMS, email or payment endpoints unless the provider is mocked (see loadtest/README.md).

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseCollection } from '../src/dashboard/postman.js';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
const base = args.includes('--base') ? args[args.indexOf('--base') + 1] : null;
const includeWrites = args.includes('--writes');

if (!file) {
  console.error('Usage: node loadtest/from-collection.mjs <collection.json> --base https://host[/prefix] [--writes]');
  process.exit(1);
}

let target = null;
if (base) {
  const url = new URL(base);
  if (url.protocol !== 'https:') throw new Error('--base must be an https:// URL.');
  target = { host: url.hostname, port: url.port ? Number(url.port) : 443, basePath: url.pathname.replace(/\/+$/, '') };
}

const collection = JSON.parse(readFileSync(file, 'utf8'));
const { requests, skipped } = parseCollection(collection, { target });

const endpoints = requests
  .filter((r) => includeWrites || r.method === 'GET')
  .map((r) => ({
    method: r.method,
    path: r.path,
    ...(r.method !== 'GET' && r.bodyFields.length ? { bodyFields: r.bodyFields } : {}),
  }));

const out = path.join(import.meta.dirname, 'endpoints.json');
writeFileSync(out, `${JSON.stringify(endpoints, null, 2)}\n`);

const writes = endpoints.filter((e) => e.method !== 'GET').length;
console.log(`Wrote ${endpoints.length} endpoint(s) to ${out} — ${endpoints.length - writes} GET, ${writes} write. ${skipped.length} skipped.`);
if (!includeWrites) {
  console.log('GET only. Add --writes to include write endpoints, but first read loadtest/README.md about OTP/SMS/payment safety.');
}

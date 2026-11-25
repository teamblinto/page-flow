#!/usr/bin/env node
// Checks worker-only secrets and log rotation on every service.
// Usage: docker compose --env-file .env.example config --format json | node infra/check-compose-secrets.mjs
import { readFileSync } from 'node:fs';

const WORKER_ONLY = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_ID',
];
const { services } = JSON.parse(readFileSync(0, 'utf8'));
const errors = [];
for (const [name, svc] of Object.entries(services)) {
  // Unrotated json-file logs grow until the disk is full.
  const log = svc.logging;
  if (log?.driver !== 'json-file' || !log.options?.['max-size'] || !log.options?.['max-file'])
    errors.push(`${name}: logging must be json-file with max-size and max-file`);
  if (svc.env_file)
    errors.push(`${name}: uses env_file; list its variables under environment instead`);
  for (const key of WORKER_ONLY) {
    if (name !== 'worker' && svc.environment && key in svc.environment) {
      errors.push(`${name}: receives worker-only secret ${key}`);
    }
  }
}
if (!('ANTHROPIC_API_KEY' in (services.worker?.environment ?? {}))) {
  errors.push('worker: ANTHROPIC_API_KEY missing from environment');
}
if (errors.length) {
  console.error(errors.join('\n'));
  process.exit(1);
}
console.log(`compose secrets ok (${Object.keys(services).length} services)`);

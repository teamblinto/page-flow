#!/usr/bin/env node
// Checks that every secret in docs/contracts.md reaches only the services that need it, that no
// unknown secret-like variable appears, and that every service rotates its logs.
// Usage: docker compose --env-file .env.example config --format json | node infra/check-compose-secrets.mjs
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * Secret -> the services that may hold it, from the env table in docs/contracts.md. `required`
 * services must have it. A new secret needs a row here and in contracts.
 */
export const SECRETS = {
  ANTHROPIC_API_KEY: { allowed: ['worker'], required: ['worker'] },
  OPENAI_API_KEY: { allowed: ['worker'], required: ['worker'] },
  GITHUB_APP_ID: { allowed: ['worker'], required: ['worker'] },
  GITHUB_APP_PRIVATE_KEY: { allowed: ['worker'], required: ['worker'] },
  GOOGLE_CHAT_WEBHOOK_URL: { allowed: ['worker'], required: [] },
  BETTER_AUTH_SECRET: { allowed: ['web'], required: ['web'] },
  GOOGLE_CLIENT_SECRET: { allowed: ['web'], required: ['web'] },
  GITHUB_WEBHOOK_SECRET: { allowed: ['web'], required: ['web'] },
  // Encrypts (web) and decrypts (worker) users' saved provider keys; nothing else may hold it.
  PROVIDER_KEY_SECRET: { allowed: ['web', 'worker'], required: ['web', 'worker'] },
  PREVIEW_TOKEN_SECRET: {
    allowed: ['web', 'preview-gateway'],
    required: ['web', 'preview-gateway'],
  },
  // Holds the Postgres password.
  DATABASE_URL: {
    allowed: ['web', 'worker', 'preview-gateway', 'migrate'],
    required: ['web', 'worker', 'preview-gateway', 'migrate'],
  },
  POSTGRES_PASSWORD: { allowed: ['postgres'], required: ['postgres'] },
  CF_API_TOKEN: { allowed: ['caddy'], required: [] },
  // A BuildKit secret for the worker and lp-runtime images only, never runtime env.
  NPM_TOKEN: { allowed: [], required: [] },
  // The Figma smoke test's token (P14.5): a CI repository secret only, never in a service. Members' own Figma
  // tokens live encrypted in the database.
  FIGMA_SMOKE_TOKEN: { allowed: [], required: [] },
};

/** Names that look like a secret; each must be in SECRETS. */
const SECRET_LIKE = /SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE|CREDENTIAL|API_KEY|WEBHOOK_URL/;
/** The only service whose image builds may receive NPM_TOKEN as a build secret. */
const NPM_TOKEN_BUILDS = new Set(['worker']);

export function checkCompose(config) {
  const services = config.services ?? {};
  const errors = [];
  for (const [name, svc] of Object.entries(services)) {
    // Unrotated json-file logs grow until the disk is full.
    const log = svc.logging;
    if (log?.driver !== 'json-file' || !log.options?.['max-size'] || !log.options?.['max-file'])
      errors.push(`${name}: logging must be json-file with max-size and max-file`);
    if (svc.env_file)
      errors.push(`${name}: uses env_file; list its variables under environment instead`);
    const env = Object.keys(svc.environment ?? {});
    for (const key of env) {
      const rule = SECRETS[key];
      if (rule && !rule.allowed.includes(name))
        errors.push(
          `${name}: receives ${key}, which only ${rule.allowed.join(', ') || 'no service'} may hold`,
        );
      if (!rule && SECRET_LIKE.test(key))
        errors.push(
          `${name}: ${key} looks like a secret but is not in docs/contracts.md and SECRETS`,
        );
    }
    for (const key of Object.keys(svc.build?.args ?? {})) {
      if (key in SECRETS || SECRET_LIKE.test(key))
        errors.push(`${name}: build arg ${key} would bake a secret into an image layer`);
    }
    for (const s of svc.secrets ?? []) {
      errors.push(`${name}: runtime secret ${s.source ?? s} mounted; secrets go in environment`);
    }
    for (const s of svc.build?.secrets ?? []) {
      const src = s.source ?? s;
      if (src !== 'NPM_TOKEN' || !NPM_TOKEN_BUILDS.has(name))
        errors.push(`${name}: build secret ${src} is not allowed`);
    }
    for (const value of Object.values(svc.labels ?? {})) {
      if (/sk-|ghp_|-----BEGIN/.test(String(value))) errors.push(`${name}: a label holds a secret`);
    }
  }
  for (const [key, rule] of Object.entries(SECRETS)) {
    for (const name of rule.required) {
      if (!services[name]) errors.push(`${name}: service missing (needs ${key})`);
      else if (!(key in (services[name].environment ?? {})))
        errors.push(`${name}: ${key} missing from environment`);
    }
  }
  return errors;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const config = JSON.parse(readFileSync(0, 'utf8'));
  const errors = checkCompose(config);
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exit(1);
  }
  console.log(`compose secrets ok (${Object.keys(config.services).length} services)`);
}

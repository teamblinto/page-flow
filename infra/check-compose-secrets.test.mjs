// P10.5(a): the compose secret check. CI also runs it on the real `docker compose config`.
import { describe, expect, it } from 'vitest';
import { checkCompose, SECRETS } from './check-compose-secrets.mjs';

const logging = { driver: 'json-file', options: { 'max-size': '10m', 'max-file': '3' } };
const env = (...keys) => Object.fromEntries(keys.map((k) => [k, 'x']));
// The env names of compose.yaml today (docker compose --env-file .env.example config).
const config = () => ({
  services: {
    caddy: { logging, environment: env('CF_API_TOKEN', 'ROOT_DOMAIN') },
    'docker-proxy': { logging, environment: env('CONTAINERS', 'IMAGES', 'NETWORKS', 'POST') },
    migrate: { logging, environment: env('DATABASE_URL') },
    postgres: { logging, environment: env('POSTGRES_DB', 'POSTGRES_PASSWORD', 'POSTGRES_USER') },
    'preview-gateway': {
      logging,
      environment: env(
        'APP_URL',
        'DATABASE_URL',
        'PORT',
        'PREVIEWS_DIR',
        'PREVIEW_TOKEN_SECRET',
        'ROOT_DOMAIN',
      ),
    },
    web: {
      logging,
      environment: env(
        'APP_URL',
        'ASSETS_DIR',
        'BETTER_AUTH_SECRET',
        'DATABASE_URL',
        'GITHUB_WEBHOOK_SECRET',
        'GOOGLE_CLIENT_ID',
        'GOOGLE_CLIENT_SECRET',
        'GOOGLE_WORKSPACE_DOMAIN',
        'LP_KIT_VERSION',
        'PORT',
        'PREVIEW_TOKEN_SECRET',
        'PROVIDER_KEY_SECRET',
        'ROOT_DOMAIN',
        'WORKSPACES_DIR',
      ),
    },
    worker: {
      logging,
      build: { secrets: [{ source: 'NPM_TOKEN' }] },
      environment: env(
        'ANTHROPIC_API_KEY',
        'APP_URL',
        'ASSETS_DIR',
        'ASSETS_HOST_DIR',
        'DATABASE_URL',
        'DOCKER_HOST',
        'GITHUB_APP_ID',
        'GITHUB_APP_PRIVATE_KEY',
        'GITHUB_ORG',
        'GOOGLE_CHAT_WEBHOOK_URL',
        'INTAKE_IMAGE',
        'KITS_DIR',
        'LP_RUNTIME_IMAGE',
        'MAX_DEV_CONTAINERS',
        'OPENAI_API_KEY',
        'PREVIEWS_DIR',
        'PROVIDER_KEY_SECRET',
        'ROOT_DOMAIN',
        'WORKSPACES_DIR',
        'WORKSPACES_HOST_DIR',
      ),
    },
  },
});

describe('checkCompose', () => {
  it('passes the current compose services', () => {
    expect(checkCompose(config())).toEqual([]);
  });

  it('covers every secret in the contracts env table', () => {
    for (const k of [
      'BETTER_AUTH_SECRET',
      'GOOGLE_CLIENT_SECRET',
      'PREVIEW_TOKEN_SECRET',
      'GITHUB_WEBHOOK_SECRET',
      'GITHUB_APP_ID',
      'GITHUB_APP_PRIVATE_KEY',
      'ANTHROPIC_API_KEY',
      'OPENAI_API_KEY',
      'DATABASE_URL',
      'GOOGLE_CHAT_WEBHOOK_URL',
      'NPM_TOKEN',
      'PROVIDER_KEY_SECRET',
      'FIGMA_SMOKE_TOKEN',
    ]) {
      expect(SECRETS).toHaveProperty(k);
    }
  });

  const leaks = [
    ['web', 'ANTHROPIC_API_KEY'],
    ['web', 'OPENAI_API_KEY'],
    ['preview-gateway', 'GITHUB_APP_PRIVATE_KEY'],
    ['web', 'GITHUB_APP_ID'],
    ['web', 'GOOGLE_CHAT_WEBHOOK_URL'],
    ['worker', 'BETTER_AUTH_SECRET'],
    ['worker', 'GOOGLE_CLIENT_SECRET'],
    ['preview-gateway', 'GITHUB_WEBHOOK_SECRET'],
    ['worker', 'PREVIEW_TOKEN_SECRET'],
    ['caddy', 'DATABASE_URL'],
    ['docker-proxy', 'DATABASE_URL'],
    ['web', 'POSTGRES_PASSWORD'],
    ['worker', 'CF_API_TOKEN'],
    ['worker', 'NPM_TOKEN'],
    ['preview-gateway', 'PROVIDER_KEY_SECRET'],
    ['migrate', 'PROVIDER_KEY_SECRET'],
    ['postgres', 'PROVIDER_KEY_SECRET'],
    ['worker', 'FIGMA_SMOKE_TOKEN'],
    ['web', 'FIGMA_SMOKE_TOKEN'],
  ];
  it.each(leaks)('fails when %s receives %s', (service, key) => {
    const c = config();
    c.services[service].environment[key] = 'x';
    expect(checkCompose(c).join('\n')).toContain(`${service}: receives ${key}`);
  });

  it.each([
    ['worker', 'ANTHROPIC_API_KEY'],
    ['web', 'BETTER_AUTH_SECRET'],
    ['preview-gateway', 'PREVIEW_TOKEN_SECRET'],
    ['migrate', 'DATABASE_URL'],
    ['web', 'PROVIDER_KEY_SECRET'],
    ['worker', 'PROVIDER_KEY_SECRET'],
  ])('fails when %s lacks %s', (service, key) => {
    const c = config();
    delete c.services[service].environment[key];
    expect(checkCompose(c).join('\n')).toContain(`${service}: ${key} missing`);
  });

  it('fails on an unknown secret-like variable', () => {
    const c = config();
    c.services.web.environment.STRIPE_SECRET_KEY = 'x';
    expect(checkCompose(c).join('\n')).toMatch(/STRIPE_SECRET_KEY looks like a secret/);
  });

  it('fails on secrets as build args, runtime secret mounts, or NPM_TOKEN outside the worker build', () => {
    const c = config();
    c.services.web.build = { args: { NPM_TOKEN: 'x' }, secrets: [{ source: 'NPM_TOKEN' }] };
    c.services.worker.secrets = [{ source: 'NPM_TOKEN' }];
    const out = checkCompose(c).join('\n');
    expect(out).toMatch(/web: build arg NPM_TOKEN/);
    expect(out).toMatch(/web: build secret NPM_TOKEN is not allowed/);
    expect(out).toMatch(/worker: runtime secret NPM_TOKEN mounted/);
  });

  it('fails on env_file and missing log rotation', () => {
    const c = config();
    c.services.web.env_file = ['.env'];
    delete c.services.caddy.logging;
    const out = checkCompose(c).join('\n');
    expect(out).toMatch(/web: uses env_file/);
    expect(out).toMatch(/caddy: logging must be/);
  });
});

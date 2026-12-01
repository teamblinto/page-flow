import { describe, expect, it, vi } from 'vitest';

// env.ts parses process.env on import and exits on failure, so give it a valid one first.
const required = {
  DATABASE_URL: 'postgres://x',
  APP_URL: 'http://localhost:3000',
  ROOT_DOMAIN: 'localhost',
  DOCKER_HOST: 'unix:///var/run/docker.sock',
  WORKSPACES_DIR: '/w',
  WORKSPACES_HOST_DIR: '/w',
  PREVIEWS_DIR: '/p',
  ASSETS_DIR: '/a',
  ASSETS_HOST_DIR: '/a',
  LP_RUNTIME_IMAGE: 'lp-runtime',
  INTAKE_IMAGE: 'page-flow-intake:latest',
  PROVIDER_KEY_SECRET: Buffer.alloc(32, 1).toString('base64'),
};
for (const [k, v] of Object.entries(required)) vi.stubEnv(k, v);
vi.stubEnv('KITS_DIR', '');
vi.stubEnv('PROJECT_TEMPLATE_DIR', '');
const { env, imageRepositorySchema } = await import('./env.js');

describe('worker env', () => {
  it('defaults KITS_DIR', () => {
    expect(env.KITS_DIR).toBe('/opt/page-flow/kits');
  });

  it('parses PROVIDER_KEY_SECRET into the 32-byte key', () => {
    expect(env.PROVIDER_KEY_SECRET).toEqual(Buffer.alloc(32, 1));
  });

  it('defaults PROJECT_TEMPLATE_DIR to the worker image path', () => {
    expect(env.PROJECT_TEMPLATE_DIR).toBe('/opt/page-flow/project-template');
  });

  it.each(['lp-runtime', 'ghcr.io/org/lp-runtime', 'registry:5000/lp-runtime'])(
    'accepts the image repository %s',
    (v) => {
      expect(imageRepositorySchema.safeParse(v).success).toBe(true);
    },
  );

  it.each(['lp-runtime:latest', 'registry:5000/lp-runtime:1.0.0', 'lp-runtime@sha256:abc', ''])(
    'rejects the image reference %j, which has a tag or digest',
    (v) => {
      expect(imageRepositorySchema.safeParse(v).success).toBe(false);
    },
  );
});

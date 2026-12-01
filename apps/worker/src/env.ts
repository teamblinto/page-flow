import { providerKeySecretSchema } from '@page-flow/shared';
import { z } from 'zod';

const optional = z
  .string()
  .optional()
  .transform((v) => (v === '' ? undefined : v));

/** An image repository without a tag or digest; the worker appends `:<kitVersion>`. A `:` before the last `/` is a registry port. */
export const imageRepositorySchema = z
  .string()
  .min(1)
  .refine(
    (v) => !v.includes('@') && !/:[^/]*$/.test(v),
    'must be a repository without a tag or digest',
  );

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  APP_URL: z.url(),
  ROOT_DOMAIN: z.string().min(1),
  ANTHROPIC_API_KEY: optional,
  OPENAI_API_KEY: optional,
  /** 32 bytes, base64: decrypts users' saved provider keys (BYOK). Never logged. */
  PROVIDER_KEY_SECRET: providerKeySecretSchema,
  DOCKER_HOST: z.string().min(1),
  WORKSPACES_DIR: z.string().min(1),
  WORKSPACES_HOST_DIR: z.string().min(1),
  PREVIEWS_DIR: z.string().min(1),
  ASSETS_DIR: z.string().min(1),
  ASSETS_HOST_DIR: z.string().min(1),
  LP_RUNTIME_IMAGE: imageRepositorySchema.default('lp-runtime'),
  INTAKE_IMAGE: z.string().regex(/^\S+$/),
  KITS_DIR: optional.pipe(z.string().default('/opt/page-flow/kits')),
  PROJECT_TEMPLATE_DIR: optional.pipe(z.string().default('/opt/page-flow/project-template')),
  MAX_DEV_CONTAINERS: z.coerce.number().int().min(1).default(2),
  GOOGLE_CHAT_WEBHOOK_URL: optional.pipe(z.url().optional()),
  GITHUB_APP_ID: optional,
  GITHUB_APP_PRIVATE_KEY: optional,
  GITHUB_ORG: optional,
});

export type Env = z.infer<typeof schema>;

function parse(): Env {
  const r = schema.safeParse(process.env);
  if (!r.success) {
    console.error(`Invalid worker environment:\n${z.prettifyError(r.error)}`);
    process.exit(1);
  }
  return r.data;
}

export const env = parse();

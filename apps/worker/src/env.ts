import { z } from 'zod';

const optional = z
  .string()
  .optional()
  .transform((v) => (v === '' ? undefined : v));

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  APP_URL: z.url(),
  ROOT_DOMAIN: z.string().min(1),
  ANTHROPIC_API_KEY: optional,
  DOCKER_HOST: z.string().min(1),
  WORKSPACES_DIR: z.string().min(1),
  WORKSPACES_HOST_DIR: z.string().min(1),
  PREVIEWS_DIR: z.string().min(1),
  ASSETS_DIR: z.string().min(1),
  LP_RUNTIME_IMAGE: z.string().min(1),
  PROJECTS_NETWORK: z.string().min(1),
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

import { kitVersionSchema } from '@page-flow/shared';
import { z } from 'zod';

export const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  APP_URL: z.url(),
  ROOT_DOMAIN: z.string().min(1),
  BETTER_AUTH_SECRET: z.string().min(32),
  GOOGLE_CLIENT_ID: z.string().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),
  GOOGLE_WORKSPACE_DOMAIN: z.string().min(1),
  PREVIEW_TOKEN_SECRET: z.string().min(32),
  GITHUB_WEBHOOK_SECRET: z.string().min(1),
  WORKSPACES_DIR: z.string().min(1),
  ASSETS_DIR: z.string().min(1),
  /** Exact kit version pinned on every new project (D4); never `latest`. */
  LP_KIT_VERSION: kitVersionSchema,
});

let cached: z.infer<typeof envSchema> | undefined;

// Parsed on first use, not at import, so `next build` runs without secrets.
export function env() {
  return (cached ??= envSchema.parse(process.env));
}

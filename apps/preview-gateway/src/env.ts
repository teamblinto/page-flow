import { z } from 'zod';

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  ROOT_DOMAIN: z.string().min(1).toLowerCase(),
  APP_URL: z.url().transform((u) => new URL(u).origin),
  PREVIEW_TOKEN_SECRET: z.string().min(32),
  PREVIEWS_DIR: z.string().min(1),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
});

export type Env = z.infer<typeof schema>;

function parse(): Env {
  const r = schema.safeParse(process.env);
  if (!r.success) {
    console.error(`Invalid preview-gateway environment:\n${z.prettifyError(r.error)}`);
    process.exit(1);
  }
  return r.data;
}

export const env = parse();

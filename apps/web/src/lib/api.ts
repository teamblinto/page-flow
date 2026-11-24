import { AccessDeniedError, assertProjectAccess } from '@page-flow/db';
import type { ProjectRole } from '@page-flow/shared';
import { z } from 'zod';
import { getSession } from './auth';
import { getDb } from './db';
import { env } from './env';

type Session = NonNullable<Awaited<ReturnType<typeof getSession>>>;
type Params = Record<string, string>;

type Options<S extends z.ZodType | undefined> = {
  /** Check membership of the project in `params.id` with at least this role. */
  minRole?: ProjectRole;
  body?: S;
  multipart?: boolean;
  onNoSession?: (req: Request) => Response;
};

type Ctx<S> = {
  req: Request;
  params: Params;
  user: Session['user'];
  body: S extends z.ZodType ? z.infer<S> : undefined;
};

/** Throw from a handler to return a JSON error. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

const error = (status: number, code: string, extra?: object) =>
  Response.json({ error: code, ...extra }, { status });

/** The one wrapper for every /api route except auth and the GitHub webhook. */
export function route<S extends z.ZodType | undefined = undefined>(
  opts: Options<S>,
  handler: (ctx: Ctx<S>) => Promise<Response>,
) {
  return async (req: Request, ctx: { params: Promise<Params> }): Promise<Response> => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        if (req.headers.get('origin') !== new URL(env().APP_URL).origin)
          return error(403, 'bad_origin');
        const type = (req.headers.get('content-type') ?? '').toLowerCase();
        if (!type.startsWith(opts.multipart ? 'multipart/form-data' : 'application/json')) {
          return error(415, 'unsupported_media_type');
        }
      }
      const session = await getSession(req.headers);
      if (!session) return opts.onNoSession?.(req) ?? error(401, 'unauthorized');
      const params = await ctx.params;
      if (opts.minRole) {
        const projectId = z.uuid().safeParse(params.id);
        if (!projectId.success) return error(404, 'not_found');
        await assertProjectAccess(getDb(), {
          projectId: projectId.data,
          userId: session.user.id,
          minRole: opts.minRole,
        });
      }
      const body = (opts.body ? opts.body.parse(await req.json()) : undefined) as Ctx<S>['body'];
      return await handler({ req, params, user: session.user, body });
    } catch (err) {
      if (err instanceof HttpError) return error(err.status, err.code);
      if (err instanceof AccessDeniedError) return error(404, 'not_found');
      if (err instanceof z.ZodError) return error(400, 'invalid_request', { issues: err.issues });
      if (err instanceof SyntaxError) return error(400, 'invalid_json');
      if (isUniqueViolation(err)) return error(409, 'conflict');
      console.error(err);
      return error(500, 'internal_error');
    }
  };
}

/** Postgres unique violation; drizzle wraps the pg error in `cause`. */
export function isUniqueViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  if ((err as { code?: unknown }).code === '23505') return true;
  return isUniqueViolation((err as { cause?: unknown }).cause);
}

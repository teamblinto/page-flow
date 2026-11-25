import { userInfo } from 'node:os';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { AI_PROVIDERS, MODEL_ROLES, PROJECT_ROLES } from '@page-flow/shared';
import { z } from 'zod';
import {
  AdminError,
  addMember,
  addModel,
  mapRole,
  removeMember,
  setModelEnabled,
} from '../admin.js';
import { createDb, type Db } from '../client.js';

export const USAGE = `Usage: pnpm --filter @page-flow/db admin <command> [flags]
  model:add      --provider <p> --model <id> --input-price <usd/Mtok> --output-price <usd/Mtok>
                 [--cached-input-price <usd/Mtok>] [--shutdown-at <ISO date>]
  model:enable   --provider <p> --model <id>
  model:disable  --provider <p> --model <id>
  role:map       --role <${MODEL_ROLES.join('|')}> --provider <p> --model <id>
  member:add     --project <slug> --email <email> --role <${PROJECT_ROLES.join('|')}>
  member:remove  --project <slug> --email <email>
Every command takes [--actor <name>] (default: the OS user) for the audit row.
Providers: ${Object.keys(AI_PROVIDERS).join(', ')}. Needs DATABASE_URL.`;

const FLAGS = [
  'provider',
  'model',
  'input-price',
  'output-price',
  'cached-input-price',
  'shutdown-at',
  'role',
  'project',
  'email',
] as const;

const price = z.string().regex(/^\d+(\.\d{1,6})?$/, 'must be a decimal USD amount');
const model = {
  provider: z.enum(Object.keys(AI_PROVIDERS) as [keyof typeof AI_PROVIDERS]),
  model: z.string().min(1),
};
const member = { project: z.string().min(1), email: z.email() };

const commandSchema = z.discriminatedUnion('command', [
  z.strictObject({
    command: z.literal('model:add'),
    ...model,
    'input-price': price,
    'output-price': price,
    'cached-input-price': price.optional(),
    'shutdown-at': z.iso.datetime({ offset: true }).or(z.iso.date()).optional(),
  }),
  z.strictObject({ command: z.enum(['model:enable', 'model:disable']), ...model }),
  z.strictObject({ command: z.literal('role:map'), role: z.enum(MODEL_ROLES), ...model }),
  z.strictObject({ command: z.literal('member:add'), ...member, role: z.enum(PROJECT_ROLES) }),
  z.strictObject({ command: z.literal('member:remove'), ...member }),
]);

/**
 * Parses argv (without node and script) and applies one change. Throws on bad args or a refused change.
 * `--actor <name>` overrides `defaultActor` (the OS user) in the audit row, e.g. inside a container.
 */
export async function runAdminCommand(
  db: Db,
  argv: string[],
  defaultActor: string,
): Promise<string> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: Object.fromEntries([...FLAGS, 'actor'].map((f) => [f, { type: 'string' }])),
  });
  const { actor: actorFlag, ...rest } = values;
  const actor = z
    .string()
    .min(1)
    .max(200)
    .parse(actorFlag ?? defaultActor);
  const args = commandSchema.parse({ ...rest, command: positionals[0] });
  switch (args.command) {
    case 'model:add': {
      const { id } = await addModel(
        db,
        {
          provider: args.provider,
          modelId: args.model,
          inputPricePerMtok: args['input-price'],
          outputPricePerMtok: args['output-price'],
          cachedInputPricePerMtok: args['cached-input-price'],
          shutdownAt: args['shutdown-at'] ? new Date(args['shutdown-at']) : undefined,
        },
        actor,
      );
      return `added ${args.provider}/${args.model} (${id}), disabled`;
    }
    case 'model:enable':
    case 'model:disable': {
      const enabled = args.command === 'model:enable';
      await setModelEnabled(db, { provider: args.provider, modelId: args.model }, enabled, actor);
      return `${enabled ? 'enabled' : 'disabled'} ${args.provider}/${args.model}`;
    }
    case 'role:map':
      await mapRole(db, args.role, { provider: args.provider, modelId: args.model }, actor);
      return `role ${args.role} -> ${args.provider}/${args.model}`;
    case 'member:add':
      await addMember(db, { projectSlug: args.project, email: args.email, role: args.role }, actor);
      return `${args.email} is ${args.role} of ${args.project}`;
    case 'member:remove':
      await removeMember(db, { projectSlug: args.project, email: args.email }, actor);
      return `removed ${args.email} from ${args.project}`;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is required');
    process.exit(1);
  }
  const { db, pool } = createDb(url);
  try {
    console.log(await runAdminCommand(db, process.argv.slice(2), userInfo().username));
  } catch (err) {
    if (err instanceof z.ZodError) console.error(`${z.prettifyError(err)}\n\n${USAGE}`);
    else if (
      err instanceof TypeError &&
      'code' in err &&
      String(err.code).startsWith('ERR_PARSE_ARGS')
    ) {
      console.error(`${err.message}\n\n${USAGE}`);
    } else if (err instanceof AdminError) console.error(`refused: ${err.message}`);
    else throw err;
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

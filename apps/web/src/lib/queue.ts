import { PgBoss } from 'pg-boss';
import { JOBS, type JobName, type JobPayloads } from '@page-flow/shared';
import { env } from './env';

const g = globalThis as typeof globalThis & { __pfBoss?: Promise<PgBoss> };

async function startSendOnlyBoss() {
  const boss = new PgBoss({
    connectionString: env().DATABASE_URL,
    max: 2,
    schedule: false,
    supervise: false,
  });
  boss.on('error', (err) => console.error('pg-boss error', err));
  await boss.start();
  for (const name of Object.values(JOBS)) await boss.createQueue(name);
  return boss;
}

function getBoss() {
  g.__pfBoss ??= startSendOnlyBoss().catch((err: unknown) => {
    g.__pfBoss = undefined;
    throw err;
  });
  return g.__pfBoss;
}

export async function enqueue<J extends JobName>(name: J, payload: JobPayloads[J]) {
  return (await getBoss()).send(name, payload);
}

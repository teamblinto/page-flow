import { createDb } from '@page-flow/db';
import { env } from './env';

type DbHandle = ReturnType<typeof createDb>;
const g = globalThis as typeof globalThis & { __pfDb?: DbHandle };

// Cached on globalThis so dev HMR does not open a new pool on every reload.
export function dbHandle(): DbHandle {
  return (g.__pfDb ??= createDb(env().DATABASE_URL));
}

export function getDb() {
  return dbHandle().db;
}

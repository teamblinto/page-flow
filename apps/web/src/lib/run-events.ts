import { RUN_EVENTS_CHANNEL, runEventNotifySchema } from '@page-flow/shared';
import { dbHandle } from './db';

type Sub = { onNotify: () => void; onListenerLost: () => void };
type SharedListener = { subs: Map<string, Set<Sub>>; ready: Promise<void> | null };

const g = globalThis as typeof globalThis & { __pfRunEvents?: SharedListener };
const state = (): SharedListener => (g.__pfRunEvents ??= { subs: new Map(), ready: null });

async function startSharedListener(s: SharedListener) {
  const client = await dbHandle().pool.connect();
  let failed = false;
  client.on('error', (err) => {
    if (failed) return;
    failed = true;
    console.error('run events listener failed', err);
    s.ready = null;
    client.release(err);
    for (const set of s.subs.values()) for (const sub of set) sub.onListenerLost();
    s.subs.clear();
  });
  client.on('notification', (msg) => {
    if (msg.channel !== RUN_EVENTS_CHANNEL || !msg.payload) return;
    let payload: unknown;
    try {
      payload = JSON.parse(msg.payload);
    } catch {
      return;
    }
    const parsed = runEventNotifySchema.safeParse(payload);
    if (parsed.success) s.subs.get(parsed.data.runId)?.forEach((sub) => sub.onNotify());
  });
  await client.query(`LISTEN ${RUN_EVENTS_CHANNEL}`);
}

/** Subscribes, then calls `onNotify` once so the caller catches up on events sent before LISTEN. */
export async function subscribeRunEvents(runId: string, sub: Sub): Promise<() => void> {
  const s = state();
  s.ready ??= startSharedListener(s).catch((err: unknown) => {
    s.ready = null;
    throw err;
  });
  await s.ready;
  let set = s.subs.get(runId);
  if (!set) s.subs.set(runId, (set = new Set()));
  set.add(sub);
  sub.onNotify();
  return () => {
    set.delete(sub);
    if (set.size === 0 && s.subs.get(runId) === set) s.subs.delete(runId);
  };
}

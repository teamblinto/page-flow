import { AccessDeniedError, assertProjectAccess, runEvents, runs } from '@page-flow/db';
import type { RunEvent } from '@page-flow/shared';
import { and, asc, eq, gt } from 'drizzle-orm';
import { z } from 'zod';
import { route } from '@/lib/api';
import { getDb } from '@/lib/db';
import { subscribeRunEvents } from '@/lib/run-events';

export const dynamic = 'force-dynamic';

const HEARTBEAT_MS = 15_000;

export const GET = route({}, async ({ req, params, user }) => {
  const db = getDb();
  const runId = z.uuid().safeParse(params.id);
  if (!runId.success) throw new AccessDeniedError();
  const [run] = await db
    .select({ projectId: runs.projectId })
    .from(runs)
    .where(eq(runs.id, runId.data));
  if (!run) throw new AccessDeniedError();
  await assertProjectAccess(db, { projectId: run.projectId, userId: user.id, minRole: 'viewer' });

  const url = new URL(req.url);
  const resumeFrom = req.headers.get('last-event-id') ?? url.searchParams.get('lastEventId');
  let lastSeq = Math.max(0, Number.parseInt(resumeFrom ?? '0', 10) || 0);

  const encoder = new TextEncoder();
  let closed = false;
  let unsubscribe = () => {};
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let close = () => {};

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (chunk: string) => {
        if (!closed) controller.enqueue(encoder.encode(chunk));
      };
      close = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
        try {
          controller.close();
        } catch {
          // close() throws when the client already cancelled the stream (WHATWG Streams).
        }
      };

      let chain = Promise.resolve();
      const sendEventsAfterLastSeq = () => {
        chain = chain
          .then(async () => {
            if (closed) return;
            const rows = await db
              .select({ seq: runEvents.seq, payload: runEvents.payload })
              .from(runEvents)
              .where(and(eq(runEvents.runId, runId.data), gt(runEvents.seq, lastSeq)))
              .orderBy(asc(runEvents.seq));
            for (const row of rows) {
              send(`id: ${row.seq}\ndata: ${JSON.stringify(row.payload)}\n\n`);
              lastSeq = row.seq;
              if ((row.payload as RunEvent).type === 'done') return close();
            }
          })
          .catch((err: unknown) => {
            console.error('run events stream failed', err);
            close();
          });
      };

      req.signal.addEventListener('abort', () => close());
      try {
        unsubscribe = await subscribeRunEvents(runId.data, {
          onNotify: sendEventsAfterLastSeq,
          onListenerLost: () => close(),
        });
      } catch (err) {
        console.error('run events subscribe failed', err);
        return close();
      }
      if (closed) return unsubscribe();
      send('retry: 3000\n\n');
      heartbeat = setInterval(() => send(': heartbeat\n\n'), HEARTBEAT_MS);
    },
    cancel() {
      close();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
});

import { createDb } from '@page-flow/db';
import { createLookups } from './db.js';
import { env } from './env.js';
import { createGateway } from './server.js';

const { db, pool } = createDb(env.DATABASE_URL);
const server = createGateway({
  rootDomain: env.ROOT_DOMAIN,
  appUrl: env.APP_URL,
  previewsDir: env.PREVIEWS_DIR,
  deps: { secret: env.PREVIEW_TOKEN_SECRET, appUrl: env.APP_URL, ...createLookups(db) },
});

server.listen(env.PORT, () => console.log(`preview-gateway listening on :${env.PORT}`));

function shutdown() {
  console.log('shutting down');
  server.close(() => void pool.end().finally(() => process.exit(0)));
  server.closeIdleConnections();
  // Long-lived HMR sockets would hold close() forever.
  setTimeout(() => process.exit(0), 5_000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { connect, makeDbCheck } from './db.js';
import { createPgSourceStore } from './sources/store.js';
import { resolveVersion } from './version.js';

const sql = connect();
const app = createApp({
  version: resolveVersion(),
  checkDb: makeDbCheck(sql),
  sources: sql ? createPgSourceStore(sql) : undefined,
});
const port = Number(process.env.PORT ?? 3000);

const server = serve({ fetch: app.fetch, port }, (info) => {
  console.warn(`api listening on :${info.port}`);
});

function shutdown() {
  server.close();
  void sql?.end({ timeout: 5 });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

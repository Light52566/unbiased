import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { FEED_PEER_LIMIT_DEFAULT, makeGetArticle } from './articles.js';
import { makeListAxes } from './axes.js';
import { parseCorsOrigins } from './cors.js';
import { connect, makeDbCheck } from './db.js';
import { makeGetEvent, makeListEvents } from './events.js';
import { makeListFeed } from './feed.js';
import { clientAddress, envInt } from './rate-limit.js';
import { createPgSourceStore } from './sources/store.js';
import { resolveVersion } from './version.js';

const sql = connect();
const app = createApp({
  version: resolveVersion(),
  checkDb: makeDbCheck(sql),
  listFeed: sql ? makeListFeed(sql) : undefined,
  listEvents: sql ? makeListEvents(sql) : undefined,
  getEvent: sql ? makeGetEvent(sql) : undefined,
  getArticle: sql
    ? makeGetArticle(sql, {
        feedPeerLimit: envInt(process.env.FEED_PEER_LIMIT, FEED_PEER_LIMIT_DEFAULT),
      })
    : undefined,
  listAxes: sql ? makeListAxes(sql) : undefined,
  sources: sql ? createPgSourceStore(sql) : undefined,
  discoveryDeadlineMs: envInt(process.env.SOURCES_DISCOVERY_TIMEOUT_MS, 10_000),
  sourcesRateLimit: {
    limit: envInt(process.env.SOURCES_RATE_LIMIT, 10),
    windowMs: envInt(process.env.SOURCES_RATE_WINDOW_SECONDS, 60) * 1000,
    clientKey: clientAddress(process.env.TRUST_PROXY === '1'),
  },
  corsOrigins: parseCorsOrigins(process.env.CORS_ORIGINS),
  score: { workerUrl: process.env.WORKER_URL || undefined },
  scoreRateLimit: {
    limit: envInt(process.env.SCORE_RATE_LIMIT, 10),
    windowMs: envInt(process.env.SCORE_RATE_WINDOW_SECONDS, 60) * 1000,
    clientKey: clientAddress(process.env.TRUST_PROXY === '1'),
  },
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

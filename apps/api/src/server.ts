// Must stay the first import: it extends zod with `.openapi()`, and every module that loads
// @unbiased/shared (directly or through @unbiased/db) builds its schemas when it is first
// imported. Loaded any later, `SharedSchema.openapi(...)` throws and the API never starts.
import '@hono/zod-openapi';
import { serve } from '@hono/node-server';
import { createPgAdminStore } from './admin-store.js';
import { spendSharesFromEnv } from './admin.js';
import { createApp } from './app.js';
import { account, session, user, verification } from '@unbiased/db';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { authConfigFromEnv, createAuth } from './auth.js';
import { connectAuthDb } from './auth-db.js';
import { smtpMagicLinkSender } from './auth-email.js';
import { FEED_PEER_LIMIT_DEFAULT, makeGetArticle } from './articles.js';
import { makeListAxes } from './axes.js';
import { parseCorsOrigins } from './cors.js';
import {
  connect,
  makeDbCheck,
  makeWorkerCheck,
  WORKER_HEARTBEAT_MAX_AGE_MINUTES_DEFAULT,
} from './db.js';
import { makeGetEvent, makeListEvents } from './events.js';
import { makeListFeed } from './feed.js';
import { Redis } from 'ioredis';
import { clientAddress, envInt, memoryStore, redisStore } from './rate-limit.js';
import { createPgListStore } from './lists/store.js';
import { createPgPlanStore } from './plans/store.js';
import { createPgSettingsStore } from './settings/store.js';
import { createPgAccountStore } from './account/store.js';
import { createPgFeedbackStore } from './feedback/store.js';
import { createPgUsageEventStore } from './usage-events/store.js';
import { createPgSourceStore } from './sources/store.js';
import { flushMonitoring, initMonitoring } from './monitoring.js';
import { resolveVersion } from './version.js';

const version = resolveVersion();
// Error tracking (Sentry). Off unless SENTRY_DSN is set.
const reportError = initMonitoring({
  dsn: process.env.SENTRY_DSN,
  release: version,
  environment: process.env.SENTRY_ENVIRONMENT,
});
const sql = connect();
// Rate-limit windows live in Redis when REDIS_URL is set, shared by every API process. If
// Redis is unreachable, each request is counted in this process instead (warned once a minute).
const redisUrl = process.env.REDIS_URL?.trim();
const redis = redisUrl
  ? new Redis(redisUrl, { maxRetriesPerRequest: 1, enableOfflineQueue: false })
  : undefined;
redis?.on('error', () => {}); // Reported through onError below; ioredis reconnects itself.
let lastRedisWarning = 0;
const rateLimitStore = redis
  ? redisStore(redis, {
      fallback: memoryStore(),
      onError: (err) => {
        if (Date.now() - lastRedisWarning < 60_000) return;
        lastRedisWarning = Date.now();
        console.warn('rate limits: Redis unavailable, counting in memory', err);
      },
    })
  : undefined;
const adminStore = sql ? createPgAdminStore(sql) : undefined;
const budgetEnv = process.env.LLM_DAILY_BUDGET_USD?.trim();
const corsOrigins = parseCorsOrigins(process.env.CORS_ORIGINS);
// Auth needs the database too; without one every request stays anonymous.
const authConfig = sql ? authConfigFromEnv() : undefined;
const listStore = sql ? createPgListStore(sql) : undefined;
const auth =
  sql && authConfig && listStore
    ? createAuth({
        config: authConfig,
        // Its own pool: drizzle would change how the shared `sql` client parses dates.
        database: drizzleAdapter(connectAuthDb(process.env.DATABASE_URL!), {
          provider: 'pg',
          schema: { user, session, account, verification },
        }),
        sendMagicLink:
          authConfig.magicLink &&
          smtpMagicLinkSender(authConfig.magicLink.smtpUrl, authConfig.magicLink.from),
        trustedOrigins: corsOrigins,
        onUserCreated: (userId) => listStore.ensureDefault(userId),
      }).service
    : undefined;
const app = createApp({
  version,
  reportError,
  checkDb: makeDbCheck(sql),
  checkWorker: makeWorkerCheck(
    sql,
    envInt(process.env.WORKER_HEARTBEAT_MAX_AGE_MINUTES, WORKER_HEARTBEAT_MAX_AGE_MINUTES_DEFAULT) *
      60_000,
  ),
  rateLimitStore,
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
  sourcesUserRateLimit: {
    limit: envInt(process.env.SOURCES_USER_RATE_LIMIT, 50),
    windowMs: envInt(process.env.SOURCES_USER_RATE_WINDOW_SECONDS, 86_400) * 1000,
  },
  corsOrigins,
  score: { workerUrl: process.env.WORKER_URL || undefined },
  scoreRateLimit: {
    limit: envInt(process.env.SCORE_RATE_LIMIT, 10),
    windowMs: envInt(process.env.SCORE_RATE_WINDOW_SECONDS, 60) * 1000,
    clientKey: clientAddress(process.env.TRUST_PROXY === '1'),
  },
  scoreUserRateLimit: {
    limit: envInt(process.env.SCORE_USER_RATE_LIMIT, 200),
    windowMs: envInt(process.env.SCORE_USER_RATE_WINDOW_SECONDS, 86_400) * 1000,
  },
  // Reads the worker's settings from the shared .env, but only whether each key is set.
  admin: {
    token: process.env.ADMIN_TOKEN || undefined,
    store: adminStore,
    envBudgetUsd: budgetEnv && Number.isFinite(Number(budgetEnv)) ? Number(budgetEnv) : null,
    geminiBudgetShare: Number(process.env.GEMINI_BUDGET_SHARE || 0.5),
    spendShares: spendSharesFromEnv(process.env),
    providers: {
      anthropic: !!process.env.ANTHROPIC_API_KEY?.trim(),
      gemini: !!process.env.GEMINI_API_KEY?.trim(),
    },
    rateLimit: { clientKey: clientAddress(process.env.TRUST_PROXY === '1') },
  },
  recordClient: adminStore?.recordClient,
  newClientsRateLimit: {
    limit: envInt(process.env.NEW_CLIENTS_RATE_LIMIT, 30),
    windowMs: envInt(process.env.NEW_CLIENTS_RATE_WINDOW_SECONDS, 3600) * 1000,
    clientKey: clientAddress(process.env.TRUST_PROXY === '1'),
  },
  auth,
  magicLinkRateLimit: {
    limit: envInt(process.env.MAGIC_LINK_RATE_LIMIT, 10),
    emailLimit: envInt(process.env.MAGIC_LINK_EMAIL_RATE_LIMIT, 3),
    windowMs: envInt(process.env.MAGIC_LINK_RATE_WINDOW_SECONDS, 900) * 1000,
    clientKey: clientAddress(process.env.TRUST_PROXY === '1'),
  },
  appSentryDsn: process.env.APP_SENTRY_DSN?.trim() || undefined,
  monitoringRateLimit: {
    limit: envInt(process.env.MONITORING_RATE_LIMIT, 30),
    windowMs: envInt(process.env.MONITORING_RATE_WINDOW_SECONDS, 60) * 1000,
    clientKey: clientAddress(process.env.TRUST_PROXY === '1'),
  },
  lists: listStore,
  plans: sql ? createPgPlanStore(sql) : undefined,
  revenueCat: {
    webhookSecret: process.env.REVENUECAT_WEBHOOK_SECRET?.trim() || undefined,
    apiKey: process.env.REVENUECAT_API_KEY?.trim() || undefined,
    allowSandbox: process.env.REVENUECAT_ALLOW_SANDBOX?.trim() === 'yes',
  },
  settings: sql ? createPgSettingsStore(sql) : undefined,
  account: sql ? createPgAccountStore(sql) : undefined,
  feedback: sql ? createPgFeedbackStore(sql) : undefined,
  feedbackRateLimit: {
    limit: envInt(process.env.FEEDBACK_RATE_LIMIT, 5),
    windowMs: envInt(process.env.FEEDBACK_RATE_WINDOW_SECONDS, 3600) * 1000,
    clientKey: clientAddress(process.env.TRUST_PROXY === '1'),
  },
  usageEvents: sql ? createPgUsageEventStore(sql) : undefined,
  usageEventsRateLimit: {
    limit: envInt(process.env.USAGE_EVENTS_RATE_LIMIT, 60),
    windowMs: envInt(process.env.USAGE_EVENTS_RATE_WINDOW_SECONDS, 3600) * 1000,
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
  void redis?.quit();
  void flushMonitoring();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

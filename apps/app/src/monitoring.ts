import * as Sentry from '@sentry/react-native';
import Constants from 'expo-constants';
import { Platform } from 'react-native';

export interface MonitoringOptions {
  /** EXPO_PUBLIC_SENTRY_DSN. Unset or empty: error tracking is off. */
  dsn?: string;
  /** Git sha of the build (app.config.js puts it in `extra.commit`). */
  commit?: string;
  /** EXPO_PUBLIC_SENTRY_ENVIRONMENT, e.g. beta. Empty: production (development in dev). */
  environment?: string;
  /**
   * Our API's POST /monitoring, which forwards events to Sentry, so ad blockers that block
   * Sentry's own host do not drop them. Unset: events go straight to Sentry.
   */
  tunnel?: string;
  /** Extra SDK options (tests: a capturing transport, no native layer). */
  overrides?: Partial<Sentry.ReactNativeOptions>;
}

/**
 * Removes everything an event could carry about the reader or what they read: user info,
 * the page URL and headers (paths hold story ids and shared-list tokens, queries hold
 * filters), breadcrumbs (console output, fetched URLs, taps) and free-form extras.
 * Exception, stack trace, release, tags and device/OS context stay.
 */
export function scrubEvent<T extends Sentry.Event>(event: T): T {
  delete event.user;
  delete event.request;
  delete event.breadcrumbs;
  delete event.extra;
  delete event.transaction;
  return event;
}

let started = false;

/**
 * Starts Sentry when a DSN is set. Every event carries the build's commit as its release and a
 * `commit` tag, so a crash can be traced to the build that threw it. Returns whether it started.
 */
export function initMonitoring(options: MonitoringOptions): boolean {
  started = startMonitoring(options);
  return started;
}

/** Whether initMonitoring started Sentry in this app (a DSN is set and this is a client). */
export function monitoringEnabled(): boolean {
  return started;
}

/**
 * Reports an Error('sentry test error') from app code, for the admin dashboard. Its stack
 * starts in this file, so the event shows whether source maps resolve to apps/app/src.
 * Returns the Sentry event id.
 */
export function sendTestError(): string {
  return Sentry.captureException(new Error('sentry test error'));
}

function startMonitoring(options: MonitoringOptions): boolean {
  const dsn = options.dsn?.trim();
  if (!dsn) return false;
  // Web pages are also rendered on the server (apps/app/server.js); only browsers report.
  if (Platform.OS === 'web' && typeof window === 'undefined') return false;
  const commit = options.commit?.trim() || undefined;
  Sentry.init({
    dsn,
    // Unknown commit (local builds): the SDK's default release (bundle id, version, build).
    ...(commit ? { release: commit } : {}),
    ...(options.tunnel ? { tunnel: options.tunnel } : {}),
    environment: options.environment?.trim() || (__DEV__ ? 'development' : 'production'),
    sendDefaultPii: false,
    // Errors only: no tracing, replays, screenshots, view hierarchies or sessions.
    tracesSampleRate: 0,
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0,
    attachScreenshot: false,
    attachViewHierarchy: false,
    enableAutoSessionTracking: false,
    maxBreadcrumbs: 0,
    beforeBreadcrumb: () => null,
    beforeSend: (event) => scrubEvent(event),
    initialScope: { tags: { service: 'app', commit: commit ?? 'unknown' } },
    ...options.overrides,
  });
  return true;
}

/**
 * The tunnel URL (`<API base>/monitoring`) when the API's address is known: EXPO_PUBLIC_API_URL,
 * or on web the same origin's `/api`. Native builds without an API URL report straight to Sentry.
 */
export function monitoringTunnel(apiUrl: string | undefined, os: string): string | undefined {
  const base = apiUrl?.trim() || (os === 'web' ? '/api' : '');
  return base ? `${base.replace(/\/+$/, '')}/monitoring` : undefined;
}

/** Monitoring settings baked into this build (env inlined by Metro, commit from app.config.js). */
export function buildMonitoringOptions(): MonitoringOptions {
  const extra = Constants.expoConfig?.extra as { commit?: unknown } | undefined;
  return {
    dsn: process.env.EXPO_PUBLIC_SENTRY_DSN,
    environment: process.env.EXPO_PUBLIC_SENTRY_ENVIRONMENT,
    commit: typeof extra?.commit === 'string' ? extra.commit : undefined,
    tunnel: monitoringTunnel(process.env.EXPO_PUBLIC_API_URL, Platform.OS),
  };
}

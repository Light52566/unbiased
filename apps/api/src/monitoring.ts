import * as Sentry from '@sentry/node';

/** Reports an unhandled error, e.g. to Sentry. Must not throw. */
export type ReportError = (err: unknown, request: { method: string; path: string }) => void;

export interface MonitoringOptions {
  /** SENTRY_DSN. Unset or empty: error tracking is off. */
  dsn?: string;
  /** Release name: the image's git sha (APP_VERSION) or the package version. */
  release: string;
  /** SENTRY_ENVIRONMENT, e.g. beta or production. */
  environment?: string;
  /** Replaces the network transport (tests). */
  transport?: Sentry.NodeOptions['transport'];
}

/**
 * Starts Sentry when a DSN is set and returns the error reporter for createApp. Every event
 * carries the release and a `commit` tag, so an error can be traced to the build that threw it.
 * No user info, cookies, headers, bodies, query strings or query data are sent.
 */
export function initMonitoring(options: MonitoringOptions): ReportError | undefined {
  const dsn = options.dsn?.trim();
  if (!dsn) return undefined;
  Sentry.init({
    dsn,
    release: options.release,
    environment: options.environment?.trim() || 'production',
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      databaseQueryData: false,
      genAI: { inputs: false, outputs: false },
    },
    // Errors only: no performance tracing, so no extra cost per request.
    tracesSampleRate: 0,
    initialScope: { tags: { service: 'api', commit: options.release } },
    ...(options.transport ? { transport: options.transport } : {}),
  });
  return (err, request) => {
    Sentry.withScope((scope) => {
      scope.setTag('http.method', request.method);
      // The route path only: query strings may carry user input.
      scope.setTag('http.path', request.path);
      Sentry.captureException(err);
    });
  };
}

/** Sends queued events before the process exits. */
export async function flushMonitoring(timeoutMs = 2000): Promise<void> {
  await Sentry.flush(timeoutMs);
}

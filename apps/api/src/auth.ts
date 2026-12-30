import { expo } from '@better-auth/expo';
import { betterAuth, type BetterAuthOptions, type BetterAuthPlugin } from 'better-auth';
import { magicLink } from 'better-auth/plugins';
import type { AuthMethods } from '@unbiased/shared';
import type { MiddlewareHandler } from 'hono';

/**
 * Accounts with self-hosted Better Auth (docs/decisions/0004-auth-provider.md).
 *
 * Hono serves the auth routes at `/auth/*`; Caddy adds the `/api` prefix in production, so
 * readers and OAuth providers see `/api/auth/*`. Each sign-in method is on only when its env
 * vars are set, and the whole of auth is off (the routes answer 503, every request is
 * anonymous) until BETTER_AUTH_SECRET and BETTER_AUTH_URL are set and there is a database.
 */

/** Path Hono mounts the Better Auth handler on, below the API root. */
export const AUTH_MOUNT = '/auth';
/** URL scheme of the iOS and Android app (apps/app/app.json): sign-in redirects back to it. */
export const APP_SCHEME = 'unbiased';
/** How long a sign-in link works, in seconds (Better Auth's default). */
export const MAGIC_LINK_EXPIRES_IN = 300;
/** Better Auth refuses shorter secrets in production. */
export const MIN_AUTH_SECRET_LENGTH = 32;

export interface AuthConfig {
  /** BETTER_AUTH_SECRET: signs session cookies and tokens. */
  secret: string;
  /** BETTER_AUTH_URL: public URL of the API root, e.g. https://example.org/api. */
  apiUrl: string;
  /** SMTP_URL and EMAIL_FROM, both set: sign-in with an email link. */
  magicLink?: { smtpUrl: string; from: string };
  /** APPLE_CLIENT_ID and APPLE_CLIENT_SECRET, both set. */
  apple?: { clientId: string; clientSecret: string; appBundleIdentifier?: string };
  /** GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, both set. */
  google?: { clientId: string; clientSecret: string };
}

const read = (env: NodeJS.ProcessEnv, key: string) => env[key]?.trim() || undefined;

/** Reads the auth settings; undefined when auth is off (no secret or URL). */
export function authConfigFromEnv(env: NodeJS.ProcessEnv = process.env): AuthConfig | undefined {
  const secret = read(env, 'BETTER_AUTH_SECRET');
  const apiUrl = read(env, 'BETTER_AUTH_URL');
  if (!secret || !apiUrl) return undefined;
  if (secret.length < MIN_AUTH_SECRET_LENGTH) {
    throw new Error(`BETTER_AUTH_SECRET must be at least ${MIN_AUTH_SECRET_LENGTH} characters`);
  }
  const config: AuthConfig = { secret, apiUrl };
  const smtpUrl = read(env, 'SMTP_URL');
  const from = read(env, 'EMAIL_FROM');
  if (smtpUrl && from) config.magicLink = { smtpUrl, from };
  const apple = { id: read(env, 'APPLE_CLIENT_ID'), secret: read(env, 'APPLE_CLIENT_SECRET') };
  if (apple.id && apple.secret) {
    config.apple = {
      clientId: apple.id,
      clientSecret: apple.secret,
      appBundleIdentifier: read(env, 'APPLE_APP_BUNDLE_IDENTIFIER'),
    };
  }
  const google = { id: read(env, 'GOOGLE_CLIENT_ID'), secret: read(env, 'GOOGLE_CLIENT_SECRET') };
  if (google.id && google.secret) {
    config.google = { clientId: google.id, clientSecret: google.secret };
  }
  return config;
}

/** The signed-in reader, as routes see it. */
export interface AuthUser {
  id: string;
  email: string;
  name: string;
  emailVerified: boolean;
  image?: string | null;
}

export interface AuthSession {
  id: string;
  userId: string;
  expiresAt: Date;
  /** When the reader signed in on this device. Refreshing a session does not move it. */
  createdAt: Date;
}

/** Which sign-in methods are on, so the app shows only those (GET /auth/providers). */
export function authMethods(config: AuthConfig): AuthMethods {
  return { emailLink: !!config.magicLink, apple: !!config.apple, google: !!config.google };
}

/** What the app needs from auth; tests can pass a fake. */
export interface AuthService {
  /** The sign-in methods that are on. */
  methods: AuthMethods;
  /** Answers a request under AUTH_MOUNT. */
  handler: (request: Request) => Promise<Response>;
  /** The session the request's cookie carries, or null. */
  getSession: (headers: Headers) => Promise<{ user: AuthUser; session: AuthSession } | null>;
}

export interface MagicLinkEmail {
  email: string;
  url: string;
  /** Accept-Language of the request that asked for the link. */
  acceptLanguage: string | null;
  /** Seconds until the link stops working. */
  expiresIn: number;
}

export interface CreateAuthOptions {
  config: AuthConfig;
  /** Better Auth database adapter (Drizzle in production). */
  database: BetterAuthOptions['database'];
  /** Sends the magic link; required when `config.magicLink` is set. */
  sendMagicLink?: (email: MagicLinkEmail) => Promise<void>;
  /** Browser origins allowed to call the auth routes (CORS_ORIGINS). */
  trustedOrigins?: readonly string[];
  /** Runs once a new reader's row is stored, e.g. to make their default list. */
  onUserCreated?: (userId: string) => Promise<void>;
}

export function createAuth(options: CreateAuthOptions) {
  const { config, onUserCreated } = options;
  const baseURL = `${config.apiUrl.replace(/\/+$/, '')}${AUTH_MOUNT}`;
  const basePath = new URL(baseURL).pathname;
  // The Expo plugin lets the phone app sign in: it trusts the app's origin header and hands the
  // session cookie back on the unbiased:// redirect after an email link or a provider.
  const plugins: BetterAuthPlugin[] = [expo()];
  if (config.magicLink) {
    const send = options.sendMagicLink;
    if (!send) throw new Error('createAuth: magic link is configured without a sender');
    plugins.push(
      magicLink({
        expiresIn: MAGIC_LINK_EXPIRES_IN,
        sendMagicLink: async ({ email, url }, ctx) =>
          send({
            email,
            url,
            acceptLanguage: ctx?.headers?.get('accept-language') ?? null,
            expiresIn: MAGIC_LINK_EXPIRES_IN,
          }),
      }),
    );
  }
  const socialProviders: NonNullable<BetterAuthOptions['socialProviders']> = {};
  if (config.apple) socialProviders.apple = config.apple;
  if (config.google) socialProviders.google = config.google;
  const trustedOrigins = [...(options.trustedOrigins ?? []), `${APP_SCHEME}://`];
  // Apple posts the sign-in result back to the callback from its own origin.
  if (config.apple) trustedOrigins.push('https://appleid.apple.com');
  // Requests that create an account (#932). Better Auth hands both database hooks of one
  // request the same endpoint context, so the session made right after the user is flagged,
  // and a later sign-in to the account, on any device, is not.
  const creatingAccount = new WeakSet<object>();

  const auth = betterAuth({
    appName: 'Unbiased',
    secret: config.secret,
    baseURL,
    basePath,
    database: options.database,
    plugins,
    socialProviders,
    trustedOrigins,
    telemetry: { enabled: false },
    session: {
      additionalFields: {
        // In get-session, so the app sends `sign_up` exactly once (usage events, #920).
        newAccount: { type: 'boolean', required: false, defaultValue: false, input: false },
      },
    },
    databaseHooks: {
      session: {
        create: {
          before: async (data, ctx) => {
            if (!ctx || !creatingAccount.has(ctx)) return;
            return { data: { ...data, newAccount: true } };
          },
        },
      },
      user: {
        create: {
          // Before, not after: after-hooks wait for the transaction, which can be after the
          // session is made.
          before: async (_data, ctx) => {
            if (ctx) creatingAccount.add(ctx);
          },
          after: async (created) => {
            if (!onUserCreated) return;
            // Sign-up must not fail over this; GET /lists makes a missing default list later.
            try {
              await onUserCreated(created.id);
            } catch (error) {
              console.warn('onUserCreated failed', error);
            }
          },
        },
      },
    },
  });

  const service: AuthService = {
    methods: authMethods(config),
    handler: (request) => {
      // Hono sees /auth/...; Better Auth routes on the public path (e.g. /api/auth/...).
      const url = new URL(request.url);
      url.pathname = basePath + url.pathname.slice(AUTH_MOUNT.length);
      return auth.handler(new Request(url, request));
    },
    getSession: async (headers) => {
      const found = await auth.api.getSession({ headers });
      if (!found) return null;
      const { user, session } = found;
      return {
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          emailVerified: user.emailVerified,
          image: user.image,
        },
        session: {
          id: session.id,
          userId: session.userId,
          expiresAt: session.expiresAt,
          createdAt: session.createdAt,
        },
      };
    },
  };
  return { auth, service };
}

declare module 'hono' {
  interface ContextVariableMap {
    /** The signed-in reader, or null for an anonymous request (set by sessionMiddleware). */
    user: AuthUser | null;
    session: AuthSession | null;
  }
}

/**
 * Sets `user` and `session` on every request: null when anonymous, when auth is off, or when
 * the session lookup fails (reading must keep working if auth has trouble).
 */
export function sessionMiddleware(auth?: Pick<AuthService, 'getSession'>): MiddlewareHandler {
  return async (c, next) => {
    let found: Awaited<ReturnType<AuthService['getSession']>> = null;
    const headers = c.req.raw.headers;
    if (auth && (headers.has('cookie') || headers.has('authorization'))) {
      try {
        found = await auth.getSession(headers);
      } catch (error) {
        console.warn('session lookup failed', error);
      }
    }
    c.set('user', found?.user ?? null);
    c.set('session', found?.session ?? null);
    await next();
  };
}

/** Answers 401 unless sessionMiddleware found a signed-in reader. */
export const requireUser: MiddlewareHandler = async (c, next) => {
  if (!c.get('user')) {
    return c.json({ error: 'unauthorized' as const, message: 'Sign in to use this' }, 401);
  }
  await next();
};

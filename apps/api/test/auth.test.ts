import { memoryAdapter } from 'better-auth/adapters/memory';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import { createApp, type AppDeps } from '../src/app.js';
import {
  authConfigFromEnv,
  createAuth,
  requireUser,
  sessionMiddleware,
  type AuthConfig,
  type AuthService,
  type MagicLinkEmail,
} from '../src/auth.js';
import { emailLanguage, MAGIC_LINK_TEXT } from '../src/auth-email.js';
import { clientAddress } from '../src/rate-limit.js';

const SECRET = 'test-secret-that-is-long-enough-for-better-auth';
const BASE_ENV = { BETTER_AUTH_SECRET: SECRET, BETTER_AUTH_URL: 'http://api.test/api' };
const READER = { id: 'u1', email: 'okur@example.org', name: '', emailVerified: true };

describe('authConfigFromEnv', () => {
  it('turns auth off without a secret or URL', () => {
    expect(authConfigFromEnv({})).toBeUndefined();
    expect(authConfigFromEnv({ BETTER_AUTH_SECRET: SECRET })).toBeUndefined();
    expect(authConfigFromEnv({ BETTER_AUTH_URL: 'http://api.test' })).toBeUndefined();
  });

  it('rejects a short secret', () => {
    expect(() => authConfigFromEnv({ ...BASE_ENV, BETTER_AUTH_SECRET: 'short' })).toThrow(/32/);
  });

  it('enables no sign-in method when no provider env vars are set', () => {
    expect(authConfigFromEnv(BASE_ENV)).toEqual({ secret: SECRET, apiUrl: 'http://api.test/api' });
  });

  it('enables the magic link only when SMTP_URL and EMAIL_FROM are both set', () => {
    expect(authConfigFromEnv({ ...BASE_ENV, SMTP_URL: 'smtp://x' })?.magicLink).toBeUndefined();
    expect(authConfigFromEnv({ ...BASE_ENV, EMAIL_FROM: 'a@b.c' })?.magicLink).toBeUndefined();
    expect(
      authConfigFromEnv({ ...BASE_ENV, SMTP_URL: 'smtp://x', EMAIL_FROM: 'a@b.c' })?.magicLink,
    ).toEqual({ smtpUrl: 'smtp://x', from: 'a@b.c' });
  });

  it('enables Apple and Google only with both their client id and secret', () => {
    const half = authConfigFromEnv({ ...BASE_ENV, APPLE_CLIENT_ID: 'a', GOOGLE_CLIENT_ID: 'g' });
    expect(half?.apple).toBeUndefined();
    expect(half?.google).toBeUndefined();
    const full = authConfigFromEnv({
      ...BASE_ENV,
      APPLE_CLIENT_ID: 'a',
      APPLE_CLIENT_SECRET: 'as',
      GOOGLE_CLIENT_ID: 'g',
      GOOGLE_CLIENT_SECRET: 'gs',
    });
    expect(full?.apple).toMatchObject({ clientId: 'a', clientSecret: 'as' });
    expect(full?.google).toEqual({ clientId: 'g', clientSecret: 'gs' });
  });
});

describe('requireUser', () => {
  const fakeAuth = (signedIn: boolean): Pick<AuthService, 'getSession'> => ({
    getSession: async () =>
      signedIn
        ? {
            user: READER,
            session: { id: 's1', userId: 'u1', expiresAt: new Date(), createdAt: new Date() },
          }
        : null,
  });
  const appWith = (auth?: Pick<AuthService, 'getSession'>) =>
    new Hono()
      .use('*', sessionMiddleware(auth))
      .get('/me', requireUser, (c) => c.json({ id: c.get('user')?.id }));

  it('answers 401 without a session', async () => {
    const res = await appWith(fakeAuth(false)).request('/me', { headers: { cookie: 'x=1' } });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: 'unauthorized' });
  });

  it('answers 401 when auth is off', async () => {
    expect((await appWith(undefined).request('/me')).status).toBe(401);
  });

  it('passes with a session', async () => {
    const res = await appWith(fakeAuth(true)).request('/me', { headers: { cookie: 'x=1' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: 'u1' });
  });

  it('treats a failing session lookup as anonymous', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = appWith({ getSession: () => Promise.reject(new Error('db down')) });
    expect((await app.request('/me', { headers: { cookie: 'x=1' } })).status).toBe(401);
    warn.mockRestore();
  });
});

/** A real Better Auth on an in-memory database, behind the real app. */
function authApp(config: AuthConfig, magicLinkRateLimit?: AppDeps['magicLinkRateLimit']) {
  const sent: MagicLinkEmail[] = [];
  const db: Record<'user' | 'session' | 'account' | 'verification', Record<string, unknown>[]> = {
    user: [],
    session: [],
    account: [],
    verification: [],
  };
  const { service } = createAuth({
    config,
    database: memoryAdapter(db),
    sendMagicLink: async (email) => {
      sent.push(email);
    },
  });
  const app = createApp({
    version: 't',
    checkDb: async () => 'ok',
    auth: service,
    magicLinkRateLimit,
  });
  // A gated route, as the bookmark and list routes will be.
  app.get('/me', requireUser, (c) => c.json({ email: c.get('user')?.email }));
  return { app, sent, db };
}

const askForLink = (
  app: ReturnType<typeof authApp>['app'],
  email: string,
  headers: Record<string, string> = {},
) =>
  app.request('http://api.test/auth/sign-in/magic-link', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'accept-language': 'tr-TR,tr;q=0.9',
      ...headers,
    },
    body: JSON.stringify({ email }),
  });

describe('/auth/*', () => {
  it('answers 503 and keeps anonymous routes working when auth is off', async () => {
    const app = createApp({ version: 't', checkDb: async () => 'ok' });
    expect((await app.request('/auth/get-session')).status).toBe(503);
    const health = await app.request('/health', { headers: { cookie: 'session=whatever' } });
    expect(health.status).toBe(200);
  });

  it('serves Better Auth with no sign-in method enabled', async () => {
    const { app } = authApp({ secret: SECRET, apiUrl: 'http://api.test/api' });
    const res = await app.request('http://api.test/auth/get-session');
    expect(res.status).toBe(200);
    expect(await res.json()).toBeNull();
    expect((await askForLink(app, 'okur@example.org')).status).toBe(404);
    expect((await app.request('/health')).status).toBe(200);
  });

  it('signs in with a magic link when it is enabled, and then passes requireUser', async () => {
    const { app, sent } = authApp({
      secret: SECRET,
      apiUrl: 'http://api.test/api',
      magicLink: { smtpUrl: 'smtp://unused', from: 'noreply@example.org' },
    });
    expect((await app.request('/me')).status).toBe(401);

    expect((await askForLink(app, 'okur@example.org')).status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      email: 'okur@example.org',
      acceptLanguage: 'tr-TR,tr;q=0.9',
      expiresIn: 300,
    });
    // The link points at the public path, behind Caddy's /api prefix.
    const link = new URL(sent[0]!.url);
    expect(link.pathname).toBe('/api/auth/magic-link/verify');

    // Caddy strips /api before the request reaches Hono.
    const verify = await app.request(`http://api.test/auth/magic-link/verify${link.search}`);
    const cookie = verify.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
    expect(cookie).toMatch(/session_token=/);

    const me = await app.request('/me', { headers: { cookie } });
    expect(me.status).toBe(200);
    expect(await me.json()).toEqual({ email: 'okur@example.org' });
  });

  it('flags only the session made by the sign-in that created the account (#932)', async () => {
    const { app, sent } = authApp({
      secret: SECRET,
      apiUrl: 'http://api.test/api',
      magicLink: { smtpUrl: 'smtp://unused', from: 'noreply@example.org' },
    });
    const signIn = async (email: string) => {
      await askForLink(app, email);
      const link = new URL(sent.at(-1)!.url);
      const verify = await app.request(`http://api.test/auth/magic-link/verify${link.search}`);
      const cookie = verify.headers
        .getSetCookie()
        .map((c) => c.split(';')[0])
        .join('; ');
      const res = await app.request('http://api.test/auth/get-session', { headers: { cookie } });
      return ((await res.json()) as { session: { newAccount?: boolean } }).session.newAccount;
    };

    expect(await signIn('okur@example.org')).toBe(true);
    // The same account again moments later, as from another device: not a sign-up.
    expect(await signIn('okur@example.org')).toBe(false);
    expect(await signIn('diger@example.org')).toBe(true);
  });

  it('hands the session cookie to the phone app on its unbiased:// redirect', async () => {
    const { app, sent } = authApp({
      secret: SECRET,
      apiUrl: 'http://api.test/api',
      magicLink: { smtpUrl: 'smtp://unused', from: 'noreply@example.org' },
    });
    // What the Expo client sends: no Origin, the app's scheme in expo-origin.
    const ask = await app.request('http://api.test/auth/sign-in/magic-link', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'expo-origin': 'unbiased://' },
      body: JSON.stringify({ email: 'okur@example.org', callbackURL: 'unbiased://auth-callback' }),
    });
    expect(ask.status).toBe(200);
    const link = new URL(sent[0]!.url);
    const verify = await app.request(`http://api.test/auth/magic-link/verify${link.search}`);
    const location = new URL(verify.headers.get('location')!);
    expect(location.protocol).toBe('unbiased:');
    expect(location.searchParams.get('cookie')).toMatch(/session_token=/);
  });
});

describe('POST /auth/sign-in/magic-link rate limit', () => {
  const CONFIG: AuthConfig = {
    secret: SECRET,
    apiUrl: 'http://api.test/api',
    magicLink: { smtpUrl: 'smtp://unused', from: 'noreply@example.org' },
  };
  // As in production behind Caddy (TRUST_PROXY=1).
  const behindProxy = (limit: number, emailLimit: number) =>
    authApp(CONFIG, { limit, emailLimit, windowMs: 60_000, clientKey: clientAddress(true) });
  const from = (ip: string) => ({ 'x-forwarded-for': ip });

  it('answers 429 after the limit for one client address', async () => {
    const { app, sent } = behindProxy(2, 100);
    expect((await askForLink(app, 'a@example.org', from('203.0.113.1'))).status).toBe(200);
    expect((await askForLink(app, 'b@example.org', from('203.0.113.1'))).status).toBe(200);
    const res = await askForLink(app, 'c@example.org', from('203.0.113.1'));
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBeTruthy();
    expect(await res.json()).toMatchObject({ error: 'rate_limited' });
    expect(sent).toHaveLength(2);
    // Another visitor has their own budget.
    expect((await askForLink(app, 'c@example.org', from('203.0.113.2'))).status).toBe(200);
  });

  it('keys on the address the proxy appended, not hops the visitor prepends', async () => {
    const { app } = behindProxy(1, 100);
    expect((await askForLink(app, 'a@example.org', from('203.0.113.1'))).status).toBe(200);
    const spoofed = from('198.51.100.7, 203.0.113.1');
    expect((await askForLink(app, 'b@example.org', spoofed)).status).toBe(429);
  });

  it('answers 429 after the limit for one email address, from any client', async () => {
    const { app, sent } = behindProxy(100, 2);
    expect((await askForLink(app, 'okur@example.org', from('203.0.113.1'))).status).toBe(200);
    expect((await askForLink(app, 'OKUR@Example.org', from('203.0.113.2'))).status).toBe(200);
    expect((await askForLink(app, 'okur@example.org', from('203.0.113.3'))).status).toBe(429);
    expect(sent).toHaveLength(2);
    expect((await askForLink(app, 'diger@example.org', from('203.0.113.3'))).status).toBe(200);
  });

  it('hands Better Auth the real client address', async () => {
    const { app, sent, db } = behindProxy(100, 100);
    // Two hops: on its own, Better Auth does not trust this header and sees no address.
    const headers = from('198.51.100.7, 203.0.113.9');
    expect((await askForLink(app, 'okur@example.org', headers)).status).toBe(200);
    const link = new URL(sent[0]!.url);
    await app.request(`http://api.test/auth/magic-link/verify${link.search}`, { headers });
    expect(db.session).toHaveLength(1);
    expect(db.session[0]).toMatchObject({ ipAddress: '203.0.113.9' });
  });

  it('limits per email by default', async () => {
    const { app } = authApp(CONFIG);
    const codes: number[] = [];
    for (let i = 0; i < 4; i++) codes.push((await askForLink(app, 'okur@example.org')).status);
    expect(codes).toEqual([200, 200, 200, 429]);
  });
});

describe('GET /auth/providers', () => {
  it('reports every method off when auth is off', async () => {
    const app = createApp({ version: 't', checkDb: async () => 'ok' });
    const res = await app.request('/auth/providers');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ emailLink: false, apple: false, google: false });
  });

  it('reports only the methods whose env vars are set', async () => {
    const { app } = authApp({
      secret: SECRET,
      apiUrl: 'http://api.test/api',
      magicLink: { smtpUrl: 'smtp://unused', from: 'noreply@example.org' },
      google: { clientId: 'g', clientSecret: 'gs' },
    });
    const res = await app.request('http://api.test/auth/providers');
    expect(await res.json()).toEqual({ emailLink: true, apple: false, google: true });
  });
});

describe('magic link email', () => {
  it('picks the first supported language and falls back to English', () => {
    expect(emailLanguage('tr-TR,tr;q=0.9,en;q=0.8')).toBe('tr');
    expect(emailLanguage('de-DE,en;q=0.5')).toBe('en');
    expect(emailLanguage('fr')).toBe('en');
    expect(emailLanguage(null)).toBe('en');
  });

  it('puts the link in every language', () => {
    for (const text of Object.values(MAGIC_LINK_TEXT)) {
      expect(text.body('https://x.test/l', 300)).toContain('https://x.test/l');
    }
  });

  it('states the configured expiry', () => {
    expect(MAGIC_LINK_TEXT.en.body('https://x.test/l', 300)).toContain('expires in 5 minutes');
    expect(MAGIC_LINK_TEXT.en.body('https://x.test/l', 600)).toContain('expires in 10 minutes');
    expect(MAGIC_LINK_TEXT.en.body('https://x.test/l', 60)).toContain('expires in 1 minute.');
    expect(MAGIC_LINK_TEXT.tr.body('https://x.test/l', 300)).toContain('5 dakika içinde');
    expect(MAGIC_LINK_TEXT.tr.body('https://x.test/l', 900)).toContain('15 dakika içinde');
  });
});

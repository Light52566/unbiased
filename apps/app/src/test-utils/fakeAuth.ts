// Stand-in for src/auth/client.ts in every test (see setup.ts): no network, no secure store.
// Tests sign a reader in with `fakeAuth.signIn(...)` and inspect the jest.fn calls.
import { useSyncExternalStore } from 'react';

interface FakeSession {
  user: { id: string; email: string; name: string; createdAt: Date };
  session: { id: string; userId: string; expiresAt: Date; newAccount: boolean };
}

let current: FakeSession | null = null;
const listeners = new Set<() => void>();
const setSession = (next: FakeSession | null) => {
  current = next;
  listeners.forEach((listener) => listener());
};
const ok = <T>(data: T) => ({ data, error: null });

const defaults = {
  magicLink: async () => ok({ status: true }),
  social: async () => ok({ redirect: true, url: 'https://accounts.example/' }),
  signOut: async () => {
    setSession(null);
    return ok({ success: true });
  },
  storeSessionCookie: async () => {},
};

export const fakeAuth = {
  magicLink: jest.fn(defaults.magicLink),
  social: jest.fn(defaults.social),
  signOut: jest.fn(defaults.signOut),
  storeSessionCookie: jest.fn(defaults.storeSessionCookie),
  /**
   * Signs a reader in, as a finished sign-in would. `newAccount`: the API's flag for the
   * sign-in that created the account (#932).
   */
  signIn(
    email: string,
    userId = 'u1',
    { newAccount = false, sessionId = 's1' }: { newAccount?: boolean; sessionId?: string } = {},
  ) {
    setSession({
      user: { id: userId, email, name: '', createdAt: new Date() },
      session: {
        id: sessionId,
        userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        newAccount,
      },
    });
  },
  reset() {
    current = null;
    fakeAuth.magicLink.mockReset().mockImplementation(defaults.magicLink);
    fakeAuth.social.mockReset().mockImplementation(defaults.social);
    fakeAuth.signOut.mockReset().mockImplementation(defaults.signOut);
    fakeAuth.storeSessionCookie.mockReset().mockImplementation(defaults.storeSessionCookie);
  },
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** The module that replaces @/auth/client. */
export const fakeAuthModule = {
  authClient: {
    useSession() {
      const data = useSyncExternalStore(subscribe, () => current);
      return { data, isPending: false, error: null };
    },
    signIn: {
      magicLink: (...args: unknown[]) => fakeAuth.magicLink(...(args as [])),
      social: (...args: unknown[]) => fakeAuth.social(...(args as [])),
    },
    signOut: (...args: unknown[]) => fakeAuth.signOut(...(args as [])),
    /** The stored session cookie the native client sends; a fixed stand-in here. */
    getCookie: async () => (current ? 'better-auth.session_token=test' : ''),
  },
  authCallbackUrl: () => '/auth-callback',
  storeSessionCookie: (...args: unknown[]) => fakeAuth.storeSessionCookie(...(args as [])),
};

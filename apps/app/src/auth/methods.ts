import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';

import { demoMode } from '@/api/client';

import { authBaseUrl } from './urls';

/** The sign-in methods the server has turned on (GET /auth/providers). */
export const AuthMethodsSchema = z.object({
  emailLink: z.boolean(),
  apple: z.boolean(),
  google: z.boolean(),
});
export type AuthMethods = z.infer<typeof AuthMethodsSchema>;

export const NO_AUTH_METHODS: AuthMethods = { emailLink: false, apple: false, google: false };

export async function fetchAuthMethods(): Promise<AuthMethods> {
  // The sample stories have no server behind them, so no way to sign in.
  if (demoMode) return NO_AUTH_METHODS;
  const res = await fetch(`${authBaseUrl}/providers`);
  if (!res.ok) throw new Error(`GET /auth/providers answered ${res.status}`);
  return AuthMethodsSchema.parse(await res.json());
}

export function hasAnyMethod(methods: AuthMethods): boolean {
  return methods.emailLink || methods.apple || methods.google;
}

export function useAuthMethods() {
  return useQuery({ queryKey: ['auth', 'providers'], queryFn: fetchAuthMethods });
}

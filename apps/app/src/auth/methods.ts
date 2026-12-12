import { useQuery } from '@tanstack/react-query';
import { AuthMethodsSchema, NO_AUTH_METHODS, type AuthMethods } from '@unbiased/shared';

import { demoMode } from '@/api/client';

import { authBaseUrl } from './urls';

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

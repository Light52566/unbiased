import { z } from 'zod';

/** The sign-in methods the server has turned on (GET /auth/providers). */
export const AuthMethodsSchema = z.object({
  emailLink: z.boolean(),
  apple: z.boolean(),
  google: z.boolean(),
});
export type AuthMethods = z.infer<typeof AuthMethodsSchema>;

/** What GET /auth/providers answers while auth is off. */
export const NO_AUTH_METHODS: AuthMethods = { emailLink: false, apple: false, google: false };

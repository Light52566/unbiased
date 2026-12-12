import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { AuthMethodsSchema, NO_AUTH_METHODS } from './index.ts';

describe('AuthMethods', () => {
  it('parses the GET /auth/providers answer', () => {
    const methods = { emailLink: true, apple: false, google: true };
    assert.deepEqual(AuthMethodsSchema.parse(methods), methods);
    assert.deepEqual(AuthMethodsSchema.parse(NO_AUTH_METHODS), NO_AUTH_METHODS);
  });

  it('rejects a missing or non-boolean method', () => {
    assert.equal(AuthMethodsSchema.safeParse({ emailLink: true, apple: false }).success, false);
    assert.equal(
      AuthMethodsSchema.safeParse({ emailLink: 'yes', apple: false, google: false }).success,
      false,
    );
  });
});

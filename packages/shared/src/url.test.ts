import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { InvalidUrlError, normaliseHomepage } from './index.ts';

describe('normaliseHomepage', () => {
  test('drops host case, default port and trailing slash', () => {
    for (const spelling of [
      'https://Example.com:443',
      'https://example.com',
      'https://EXAMPLE.com//',
    ]) {
      assert.equal(normaliseHomepage(spelling), 'https://example.com/', spelling);
    }
  });

  test('turns an IDN host into punycode whatever its case', () => {
    assert.equal(normaliseHomepage('https://ÖRNEK.example:443/'), 'https://xn--rnek-4qa.example/');
    assert.equal(normaliseHomepage('https://örnek.example'), 'https://xn--rnek-4qa.example/');
  });

  test('throws InvalidUrlError, not a raw TypeError, for unparseable input', () => {
    for (const input of ['not a url', '', 'example.com']) {
      assert.throws(() => normaliseHomepage(input), InvalidUrlError, JSON.stringify(input));
    }
  });
});

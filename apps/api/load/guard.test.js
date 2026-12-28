import { describe, expect, it } from 'vitest';

import { MAX_SNIPPETS, resolveTarget, snippetCount } from './guard.js';
import { multiplier, peakRates } from './profile.js';

const PROD = { LOAD_PRODUCTION_HOSTS: 'beta.example.com, example.com' };

describe('resolveTarget', () => {
  it('has no default target', () => {
    expect(() => resolveTarget({})).toThrow(/LOAD_BASE_URL is not set/);
    expect(() => resolveTarget({ LOAD_BASE_URL: '  ' })).toThrow(/LOAD_BASE_URL is not set/);
  });

  it('rejects what is not an http(s) URL', () => {
    expect(() => resolveTarget({ LOAD_BASE_URL: 'ftp://localhost' })).toThrow(/not an http/);
    expect(() => resolveTarget({ LOAD_BASE_URL: 'localhost:3000' })).toThrow(/not an http/);
  });

  it('accepts local targets without naming production', () => {
    for (const url of [
      'http://localhost:3000',
      'http://127.0.0.1:3000/',
      'http://[::1]:3000',
      'http://192.168.1.20/api',
      'http://10.0.0.5',
      'http://172.20.0.3:3000',
    ]) {
      expect(resolveTarget({ LOAD_BASE_URL: url })).toBe(url.replace(/\/$/, ''));
    }
  });

  it('needs the production hosts before it allows a remote target', () => {
    expect(() => resolveTarget({ LOAD_BASE_URL: 'https://staging.example.org/api' })).toThrow(
      /LOAD_PRODUCTION_HOSTS is not set/,
    );
    expect(() => resolveTarget({ LOAD_BASE_URL: 'http://172.32.0.1' })).toThrow(
      /LOAD_PRODUCTION_HOSTS/,
    );
  });

  it('refuses a production host', () => {
    for (const url of [
      'https://beta.example.com/api',
      'https://BETA.example.com./api',
      'https://example.com:443',
    ]) {
      expect(() => resolveTarget({ ...PROD, LOAD_BASE_URL: url })).toThrow(/production host/);
    }
  });

  it('allows production only with LOAD_ALLOW_PRODUCTION=yes', () => {
    const env = { ...PROD, LOAD_BASE_URL: 'https://beta.example.com/api' };
    expect(() => resolveTarget({ ...env, LOAD_ALLOW_PRODUCTION: '1' })).toThrow(/production/);
    expect(() => resolveTarget({ ...env, LOAD_ALLOW_PRODUCTION: 'true' })).toThrow(/production/);
    expect(resolveTarget({ ...env, LOAD_ALLOW_PRODUCTION: 'yes' })).toBe(
      'https://beta.example.com/api',
    );
  });

  it('allows a staging host that is not on the production list', () => {
    expect(resolveTarget({ ...PROD, LOAD_BASE_URL: 'https://staging.example.com/api/' })).toBe(
      'https://staging.example.com/api',
    );
  });
});

describe('snippetCount', () => {
  it('is off by default', () => {
    expect(snippetCount({})).toBe(0);
  });

  it('takes a small whole number and refuses more than the cap', () => {
    expect(snippetCount({ LOAD_SNIPPETS: '5' })).toBe(5);
    expect(() => snippetCount({ LOAD_SNIPPETS: String(MAX_SNIPPETS + 1) })).toThrow(/cap/);
    expect(() => snippetCount({ LOAD_SNIPPETS: '-1' })).toThrow(/whole number/);
    expect(() => snippetCount({ LOAD_SNIPPETS: '2.5' })).toThrow(/whole number/);
  });
});

describe('profile', () => {
  it('gives the rates documented in the runbook', () => {
    expect(peakRates()).toEqual({
      sessionsPerDay: 2000,
      sessionsPerMinute: 15,
      requestsPerSession: 7,
      requestsPerSecond: 1.75,
    });
  });

  it('scales by LOAD_MULTIPLIER within bounds', () => {
    expect(multiplier({})).toBe(1);
    expect(multiplier({ LOAD_MULTIPLIER: '3' })).toBe(3);
    expect(() => multiplier({ LOAD_MULTIPLIER: '0' })).toThrow();
    expect(() => multiplier({ LOAD_MULTIPLIER: '50' })).toThrow();
  });
});

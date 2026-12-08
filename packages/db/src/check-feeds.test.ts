import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { checkFeed, classify, looksLikeFeed, renderTable } from './check-feeds.ts';
import type { SourceEntry } from './source-list.ts';

const turkishRss = `\uFEFF<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Örnek Gazete – Gündem</title>
<item><title>Meclis'te bütçe görüşmeleri sürüyor</title></item></channel></rss>`;
const atom =
  '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>x</title></feed>';
const html = '<!doctype html><html><head><title>Ana sayfa</title></head></html>';

const source: SourceEntry & { feed_url: string } = {
  name: 'Örnek Gazete',
  homepage: 'https://ornek.com.tr/',
  feed_url: 'https://ornek.com.tr/rss',
  kind: 'newspaper',
  country: 'TR',
  language: 'tr',
  owner: null,
  prior_ratings: [],
  summary_only: false,
};

describe('looksLikeFeed', () => {
  it('accepts RSS with a BOM, Atom and RDF', () => {
    assert.equal(looksLikeFeed(turkishRss), true);
    assert.equal(looksLikeFeed(atom), true);
    assert.equal(looksLikeFeed('<rdf:RDF xmlns:rdf="x">'), true);
  });
  it('rejects HTML', () => {
    assert.equal(looksLikeFeed(html), false);
  });
});

describe('classify', () => {
  const url = 'https://ornek.com.tr/rss';
  it('ok when the feed answers directly', () => {
    assert.deepEqual(classify(url, { status: 200, url, body: turkishRss }), {
      status: 'ok',
      detail: 'HTTP 200',
      finalUrl: null,
    });
  });
  it('redirected when it lands elsewhere', () => {
    const r = classify(url, {
      status: 200,
      url: 'https://www.ornek.com.tr/rss.xml',
      body: turkishRss,
    });
    assert.equal(r.status, 'redirected');
    assert.equal(r.finalUrl, 'https://www.ornek.com.tr/rss.xml');
  });
  it('not_a_feed for an HTML page', () => {
    assert.equal(classify(url, { status: 200, url, body: html }).status, 'not_a_feed');
  });
  it('failed for a non-2xx answer', () => {
    assert.deepEqual(classify(url, { status: 404, url, body: html }), {
      status: 'failed',
      detail: 'HTTP 404',
      finalUrl: null,
    });
  });
});

describe('checkFeed', () => {
  it('reports a network error as failed', async () => {
    const fetcher = (() => Promise.reject(new Error('getaddrinfo ENOTFOUND'))) as typeof fetch;
    const r = await checkFeed(source, fetcher);
    assert.equal(r.status, 'failed');
    assert.equal(r.detail, 'getaddrinfo ENOTFOUND');
  });
  it('reads the body and final URL from the response', async () => {
    const fetcher = (() =>
      Promise.resolve(
        Object.defineProperty(new Response(turkishRss, { status: 200 }), 'url', {
          value: 'https://ornek.com.tr/rss',
        }),
      )) as typeof fetch;
    const r = await checkFeed(source, fetcher);
    assert.equal(r.status, 'ok');
    assert.equal(r.name, 'Örnek Gazete');
  });
});

describe('renderTable', () => {
  it('lists failures first and counts each status', () => {
    const table = renderTable([
      {
        name: 'A',
        country: 'US',
        feedUrl: 'https://a/rss',
        status: 'ok',
        detail: 'HTTP 200',
        finalUrl: null,
      },
      {
        name: 'B|x',
        country: 'TR',
        feedUrl: 'https://b/rss',
        status: 'failed',
        detail: 'HTTP 500',
        finalUrl: null,
      },
    ]);
    assert.match(table, /failed: 1, not_a_feed: 0, redirected: 0, ok: 1/);
    const rows = table.split('\n').filter((l) => l.startsWith('| failed') || l.startsWith('| ok'));
    assert.deepEqual(
      rows.map((r) => r.split(' | ')[0]),
      ['| failed', '| ok'],
    );
    assert.match(table, /B\\\|x/);
  });
});

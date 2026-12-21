import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  MAX_BODY_BYTES,
  checkFeed,
  classify,
  hasItems,
  looksLikeFeed,
  mapPool,
  readHead,
  renderTable,
} from './check-feeds.ts';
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
  free_plan: false,
  article_path: null,
  previous_homepages: [],
};

describe('looksLikeFeed', () => {
  it('accepts RSS with a BOM, Atom and RDF', () => {
    assert.equal(looksLikeFeed(turkishRss), true);
    assert.equal(looksLikeFeed(atom), true);
    assert.equal(looksLikeFeed('<rdf:RDF xmlns:rdf="x">'), true);
  });
  it('accepts news sitemaps and sitemap indexes', () => {
    const ns = 'xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"';
    assert.equal(looksLikeFeed(`<?xml version="1.0"?>\n<urlset ${ns}>`), true);
    assert.equal(looksLikeFeed(`<?xml version="1.0"?>\n<sitemapindex ${ns}>`), true);
  });
  it('rejects HTML', () => {
    assert.equal(looksLikeFeed(html), false);
  });
});

describe('hasItems', () => {
  it('finds RSS items, Atom entries and sitemap urls', () => {
    assert.equal(hasItems(turkishRss), true);
    assert.equal(
      hasItems(atom.replace('</feed>', '<entry><title>Wahl</title></entry></feed>')),
      true,
    );
    assert.equal(hasItems('<urlset><url><loc>https://elpais.com/a</loc></url></urlset>'), true);
    assert.equal(hasItems('<sitemapindex><sitemap><loc>https://x/1</loc></sitemap>'), true);
  });
  it('does not mistake the urlset or sitemapindex root for an item', () => {
    assert.equal(hasItems(atom), false);
    assert.equal(hasItems('<urlset xmlns="x"></urlset>'), false);
    assert.equal(hasItems('<sitemapindex xmlns="x"></sitemapindex>'), false);
  });
  it('finds an RDF item after a long <items> sequence', () => {
    const seq = Array.from(
      { length: 400 },
      (_, i) => `<rdf:li rdf:resource="https://www.dw.com/tr/haber-${i}"/>`,
    ).join('');
    const rdf =
      '<rdf:RDF><channel><title>DW Türkçe</title><items><rdf:Seq>' +
      seq +
      '</rdf:Seq></items></channel><item rdf:about="https://www.dw.com/tr/haber-0"><title>Seçim</title></item></rdf:RDF>';
    assert.ok(rdf.length > 16 * 1024);
    assert.ok(rdf.length < MAX_BODY_BYTES);
    assert.equal(hasItems(rdf), true);
    assert.equal(hasItems(rdf.replace(/<item [\s\S]*<\/item>/, '')), false);
  });
  it('does not count the <url> of an RSS channel image as an item', () => {
    const url = 'https://ornek.com.tr/rss';
    const rssWithLogo =
      '<rss version="2.0"><channel><title>Gündem</title>' +
      '<image><url>https://ornek.com.tr/logo.png</url><title>Gündem</title></image></channel></rss>';
    assert.equal(hasItems(rssWithLogo), false);
    assert.equal(classify(url, { status: 200, url, body: rssWithLogo }).status, 'empty');
  });
  it('finds a sitemap url whose <loc> is not its first child', () => {
    assert.equal(
      hasItems('<urlset>\n  <url>\n    <news:news/>\n    <loc>https://x/a</loc>\n  </url>'),
      true,
    );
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
  it('empty for a feed with no items or entries', () => {
    const emptyRss =
      '<?xml version="1.0"?><rss version="2.0"><channel><title>Gündem</title></channel></rss>';
    assert.deepEqual(classify(url, { status: 200, url, body: emptyRss }), {
      status: 'empty',
      detail: 'HTTP 200',
      finalUrl: null,
    });
    assert.equal(classify(url, { status: 200, url, body: atom }).status, 'empty');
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

/** A body that never ends: the Turkish RSS head, then filler items forever. */
function endlessFeed(): {
  stream: ReadableStream<Uint8Array>;
  pulled: () => number;
  cancelled: () => boolean;
} {
  const enc = new TextEncoder();
  const head = enc.encode(turkishRss.replace('</channel></rss>', ''));
  const filler = enc.encode(
    '<item><title>Gündem: ekonomi ve şehir haberleri</title></item>'.repeat(64),
  );
  let pulled = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = pulled === 0 ? head : filler;
      pulled += chunk.byteLength;
      controller.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  return { stream, pulled: () => pulled, cancelled: () => cancelled };
}

describe('readHead', () => {
  it('stops at the cap on an endless body and cancels the stream', async () => {
    const feed = endlessFeed();
    const text = await readHead(new Response(feed.stream), 4096);
    assert.ok(Buffer.byteLength(text) <= 4096);
    assert.ok(text.includes('Örnek Gazete'));
    assert.ok(feed.pulled() < 4096 * 4, `pulled ${feed.pulled()} bytes`);
    assert.equal(feed.cancelled(), true);
  });
  it('decodes multi-byte characters split across chunks', async () => {
    const bytes = new TextEncoder().encode('<rss>Gündem şöyle</rss>');
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const b of bytes) controller.enqueue(new Uint8Array([b]));
        controller.close();
      },
    });
    assert.equal(await readHead(new Response(stream)), '<rss>Gündem şöyle</rss>');
  });
});

describe('checkFeed body cap', () => {
  it('classifies an oversized feed without reading all of it', async () => {
    const feed = endlessFeed();
    const fetcher = (() =>
      Promise.resolve(
        Object.defineProperty(new Response(feed.stream, { status: 200 }), 'url', {
          value: source.feed_url,
        }),
      )) as typeof fetch;
    const r = await checkFeed(source, fetcher);
    assert.equal(r.status, 'ok');
    assert.ok(feed.pulled() < MAX_BODY_BYTES * 2, `pulled ${feed.pulled()} bytes`);
  });
});

describe('mapPool', () => {
  it('keeps the limit and does not let one slow item stall the others', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let releaseSlow!: () => void;
    const slowDone = new Promise<void>((resolve) => (releaseSlow = resolve));
    const finished: string[] = [];
    const items = ['slow', ...Array.from({ length: 11 }, (_, i) => `fast${i}`)];
    const run = mapPool(items, 6, async (item) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (item === 'slow') await slowDone;
      else await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight--;
      finished.push(item);
      return item.toUpperCase();
    });
    // Let every fast item through while the slow one is still pending.
    while (finished.length < 11) await new Promise((resolve) => setTimeout(resolve, 1));
    assert.equal(finished.includes('slow'), false);
    releaseSlow();
    assert.deepEqual(
      await run,
      items.map((i) => i.toUpperCase()),
    );
    assert.equal(maxInFlight, 6);
  });
  it('handles fewer items than the limit and an empty list', async () => {
    assert.deepEqual(await mapPool([1, 2], 6, async (n) => n * 2), [2, 4]);
    assert.deepEqual(await mapPool([], 6, async (n) => n), []);
  });
});

describe('renderTable', () => {
  it('escapes backticks, < and newlines in cells', () => {
    const table = renderTable([
      {
        name: 'Cumhuriyet `Gündem`\n<script>',
        country: 'TR',
        feedUrl: 'https://c/rss',
        status: 'failed',
        detail: 'bağlantı\r\nkesildi',
        finalUrl: null,
      },
    ]);
    const row = table.split('\n').find((l) => l.startsWith('| failed'));
    assert.equal(
      row,
      '| failed | TR | Cumhuriyet \\`Gündem\\` &lt;script> | https://c/rss | bağlantı kesildi |  |',
    );
  });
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
    assert.match(table, /failed: 1, not_a_feed: 0, empty: 0, redirected: 0, ok: 1/);
    const rows = table.split('\n').filter((l) => l.startsWith('| failed') || l.startsWith('| ok'));
    assert.deepEqual(
      rows.map((r) => r.split(' | ')[0]),
      ['| failed', '| ok'],
    );
    assert.match(table, /B\\\|x/);
  });
});

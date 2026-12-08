// Sample stories for builds with no API to talk to, such as PR previews before the
// beta server exists. They go through the real API client (and its zod checks) via
// a fake fetch, so the app behaves as it would against GET /feed and GET /articles/{id}.
// Every headline here is made up; the feed shows a banner saying so.
import type { Article, ArticleDetail, FeedPage } from '@unbiased/shared';

type Sample = Pick<Article, 'title' | 'summary' | 'language' | 'country'>;

const SAMPLES: Sample[] = [
  {
    title: 'City council approves new protected bike lanes downtown',
    summary:
      'The plan adds 12 miles of lanes over two years. Supporters cite safety data; some business owners worry about parking.',
    language: 'en',
    country: 'US',
  },
  {
    title: 'İstanbul’da yeni metro hattı için ihale tarihi açıklandı',
    summary:
      'Belediye, hattın 2029’da hizmete girmesini hedefliyor. Muhalefet maliyet hesaplarının paylaşılmasını istiyor.',
    language: 'tr',
    country: 'TR',
  },
  {
    title: 'Senate committee advances bipartisan farm bill',
    summary:
      'The bill extends crop insurance and trims some subsidy programs. A floor vote is expected next month.',
    language: 'en',
    country: 'US',
  },
  {
    title: 'Merkez Bankası faiz kararını açıkladı',
    summary:
      'Kurul politika faizini sabit tuttu. Ekonomistler kararın beklentilerle uyumlu olduğunu söylüyor.',
    language: 'tr',
    country: 'TR',
  },
  {
    title: 'EU ministers agree on common rules for short-term rentals',
    summary:
      'Platforms will have to share booking data with cities. Member states have 24 months to apply the rules.',
    language: 'en',
    country: 'BE',
  },
  {
    title: 'State lawmakers debate later school start times',
    summary:
      'Pediatric groups back the change. Districts say bus schedules and costs would be hard to adjust.',
    language: 'en',
    country: 'US',
  },
  {
    title: 'Anadolu’da kuraklık: çiftçiler sulama desteği bekliyor',
    summary:
      'Tarım Bakanlığı yeni destek paketi üzerinde çalıştığını açıkladı. Üretici birlikleri gecikmeden şikâyetçi.',
    language: 'tr',
    country: 'TR',
  },
  {
    title: 'Bundestag debattiert über neues Heizungsgesetz',
    summary:
      'Die Regierung will Förderungen ausweiten. Die Opposition kritisiert die Kosten für Mieter.',
    language: 'de',
    country: 'DE',
  },
  {
    title: 'Tech companies face new transparency rules for recommendation feeds',
    summary: null,
    language: 'en',
    country: 'US',
  },
  {
    title: 'Üniversite sınavında yeni düzenleme tartışılıyor',
    summary:
      'ÖSYM, soru sayısında değişiklik önerdi. Öğretmen sendikaları hazırlık süresinin kısa olduğunu belirtiyor.',
    language: 'tr',
    country: 'TR',
  },
];

/** How many sample articles the fake feed holds: enough for a few pages of scrolling. */
export const DEMO_ARTICLE_COUNT = 45;

const START = Date.parse('2026-12-08T09:00:00.000Z');

/** The sample feed, newest first: the samples repeated with ids, URLs and times filled in. */
export const demoArticles: Article[] = Array.from({ length: DEMO_ARTICLE_COUNT }, (_, i) => {
  const sample = SAMPLES[i % SAMPLES.length]!;
  const n = String(i + 1).padStart(12, '0');
  return {
    ...sample,
    id: `00000000-0000-4000-8000-${n}`,
    sourceId: `00000000-0000-4000-9000-${String((i % 4) + 1).padStart(12, '0')}`,
    url: `https://example.com/sample/${i + 1}`,
    publishedAt: new Date(START - i * 47 * 60_000).toISOString(),
  };
});

const list = (value: string | null) => (value ? value.split(',') : undefined);

/** Answers GET /feed like the API does (filters, limit, cursor) from `demoArticles`. */
export function demoFeedPage(url: URL): FeedPage {
  const countries = list(url.searchParams.get('countries'));
  const languages = list(url.searchParams.get('languages'));
  const items = demoArticles.filter(
    (a) =>
      (!countries || countries.includes(a.country)) &&
      (!languages || languages.includes(a.language)),
  );
  const limit = Number(url.searchParams.get('limit') ?? 20);
  const offset = Number(url.searchParams.get('cursor') ?? 0);
  const end = offset + limit;
  return { items: items.slice(offset, end), nextCursor: end < items.length ? String(end) : null };
}

/** Made-up outlets for the sample stories, one per `sourceId` above. */
const DEMO_SOURCE_NAMES = ['Sample Daily', 'Örnek Haber', 'Sample Wire', 'Beispiel Zeitung'];

/** Answers GET /articles/{id} like the API does: the article and its source, or undefined. */
export function demoArticle(id: string): ArticleDetail | undefined {
  const article = demoArticles.find((a) => a.id === id);
  if (!article) return undefined;
  const n = Number(article.sourceId.slice(-12));
  return {
    ...article,
    source: {
      id: article.sourceId,
      name: DEMO_SOURCE_NAMES[n - 1]!,
      url: `https://example.com/sample-source/${n}`,
    },
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A fetch for the API client that serves the sample stories after a short, realistic delay. */
export const demoFetch: typeof fetch = async (input) => {
  const url = new URL(
    typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
  );
  await new Promise((resolve) => setTimeout(resolve, 400));
  if (url.pathname.endsWith('/feed')) return json(demoFeedPage(url));
  const articleId = /\/articles\/([^/]+)$/.exec(url.pathname)?.[1];
  const article = articleId ? demoArticle(decodeURIComponent(articleId)) : undefined;
  if (article) return json(article);
  return json({ error: 'not_found', message: 'Not found' }, 404);
};

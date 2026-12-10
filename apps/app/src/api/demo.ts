// Sample stories for builds with no API to talk to, such as PR previews before the
// beta server exists. They go through the real API client (and its zod checks) via
// a fake fetch, so the app behaves as it would against GET /feed, GET /articles/{id},
// GET/POST /sources, GET /axes and GET /events.
// Every headline here is made up; the feed shows a banner saying so.
import type {
  AddSourceRequest,
  Article,
  ArticleDetail,
  Axis,
  EventPage,
  EventSummary,
  FeedPage,
  Source,
} from '@unbiased/shared';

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

const demoSourceId = (n: number) => `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`;

/**
 * Made-up outlets, as GET /sources lists them: curated ones in the US, the EU and Türkiye,
 * plus one reader-added source, which the picker hides because it isn't the reader's.
 */
export const DEMO_SOURCES: Source[] = (
  [
    ['Sample Daily', 'US', 'en', true],
    ['Örnek Haber', 'TR', 'tr', true],
    ['Sample Wire', 'BE', 'en', true],
    ['Beispiel Zeitung', 'DE', 'de', true],
    ['Sample Ledger', 'US', 'en', true],
    ['Örnek Gazete', 'TR', 'tr', true],
    ['Someone Else’s Blog', 'US', 'en', false],
  ] as const
).map(([name, country, language, isCurated], i) => ({
  id: demoSourceId(i + 1),
  name,
  url: `https://example.com/sample-source/${i + 1}`,
  country,
  language,
  ownership: null,
  isCurated,
}));

/** Which of DEMO_SOURCES (1-based) published each sample, matching its country and language. */
const SAMPLE_SOURCES = [1, 2, 5, 6, 3, 1, 2, 4, 5, 6];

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
    sourceId: demoSourceId(SAMPLE_SOURCES[i % SAMPLES.length]!),
    url: `https://example.com/sample/${i + 1}`,
    publishedAt: new Date(START - i * 47 * 60_000).toISOString(),
  };
});

const list = (value: string | null) => (value ? value.split(',') : undefined);

/** A whole number at least `min` from a query param, or `fallback` if it is missing or isn't one. */
const whole = (value: string | null, min: number, fallback: number) => {
  const n = value ? Number(value) : NaN;
  return Number.isInteger(n) && n >= min ? n : fallback;
};

/** Answers GET /feed like the API does (filters, limit, cursor) from `demoArticles`. */
export function demoFeedPage(url: URL): FeedPage {
  const sourceIds = list(url.searchParams.get('sourceIds'));
  const countries = list(url.searchParams.get('countries'));
  const languages = list(url.searchParams.get('languages'));
  const items = demoArticles.filter(
    (a) =>
      (!sourceIds || sourceIds.includes(a.sourceId)) &&
      (!countries || countries.includes(a.country)) &&
      (!languages || languages.includes(a.language)),
  );
  // Bad paging params fall back to the first page of 20 rather than an empty page.
  const limit = whole(url.searchParams.get('limit'), 1, 20);
  const offset = whole(url.searchParams.get('cursor'), 0, 0);
  const end = offset + limit;
  // Samples are unscored, as on GET /articles/{id}: no made-up bias scores.
  return {
    items: items.slice(offset, end).map((a) => ({ ...a, source: demoSourceOf(a), scores: [] })),
    nextCursor: end < items.length ? String(end) : null,
  };
}

/** The sample's outlet as GET /feed and GET /articles/{id} embed it. */
function demoSourceOf(article: Article): ArticleDetail['source'] {
  const { name, url } = DEMO_SOURCES.find((s) => s.id === article.sourceId)!;
  return { id: article.sourceId, name, url };
}

/** Answers GET /articles/{id} like the API does: the article and its source, or undefined. */
export function demoArticle(id: string): ArticleDetail | undefined {
  const article = demoArticles.find((a) => a.id === id);
  if (!article) return undefined;
  return { ...article, source: demoSourceOf(article), scores: [] };
}

/** Answers GET /sources like the API does: optional country/language, curated first. */
export function demoSources(url: URL): Source[] {
  const country = url.searchParams.get('country');
  const language = url.searchParams.get('language');
  return DEMO_SOURCES.filter(
    (s) => (!country || s.country === country) && (!language || s.language === language),
  ).sort((a, b) => Number(b.isCurated) - Number(a.isCurated) || a.name.localeCompare(b.name));
}

const added = new Map<string, Source>();

/**
 * Answers POST /sources without fetching anything: any http(s) URL "has a feed" and becomes
 * a source named after its host. The same site gives the same source again (status 200).
 */
export function demoAddSource(body: AddSourceRequest): { status: number; body: unknown } {
  let site: URL;
  try {
    site = new URL(body.url);
    if (site.protocol !== 'http:' && site.protocol !== 'https:') throw new Error('scheme');
  } catch {
    return { status: 422, body: { error: 'invalid_url', message: 'Not an http(s) URL' } };
  }
  const existing = added.get(site.origin);
  if (existing) return { status: 200, body: existing };
  const source: Source = {
    id: `00000000-0000-4000-a000-${String(added.size + 1).padStart(12, '0')}`,
    name: body.name ?? site.hostname,
    url: `${site.origin}/`,
    country: body.country,
    language: body.language ?? 'en',
    ownership: null,
    isCurated: false,
  };
  added.set(site.origin, source);
  return { status: 201, body: source };
}

/** The launch axes, as `pnpm --filter @unbiased/db seed` writes them. */
export const DEMO_AXES: Axis[] = [
  {
    id: 'economic',
    name: { en: 'Economic', tr: 'Ekonomik' },
    description: {
      en: 'Attitude to markets, redistribution and the role of the state in the economy.',
      tr: 'Piyasalara, yeniden dağıtıma ve devletin ekonomideki rolüne bakış.',
    },
    negativePole: { en: 'Left', tr: 'Sol' },
    positivePole: { en: 'Right', tr: 'Sağ' },
  },
  {
    id: 'social',
    name: { en: 'Social', tr: 'Toplumsal' },
    description: {
      en: 'Attitude to personal freedom versus authority and order.',
      tr: 'Bireysel özgürlüğe karşı otorite ve düzene bakış.',
    },
    negativePole: { en: 'Libertarian', tr: 'Özgürlükçü' },
    positivePole: { en: 'Authoritarian', tr: 'Otoriter' },
  },
  {
    id: 'government_alignment',
    name: { en: 'Government alignment', tr: 'Hükümete yakınlık' },
    description: {
      en: 'How closely coverage follows the line of the government in power.',
      tr: 'Haberin iktidardaki hükümetin çizgisini ne kadar izlediği.',
    },
    negativePole: { en: 'Opposition', tr: 'Muhalif' },
    positivePole: { en: 'Government-aligned', tr: 'Hükümet yanlısı' },
  },
];

type DemoEvent = EventSummary & { countries: string[]; languages: string[] };

/**
 * Made-up events, most recently seen first, each with the countries and languages its
 * articles come from. One is untitled, as events are until the clusterer names them.
 */
export const DEMO_EVENTS: DemoEvent[] = (
  [
    ['Merkez Bankası faiz kararı', ['TR'], ['tr'], 9],
    ['City council vote on downtown bike lanes', ['US'], ['en'], 4],
    ['İstanbul metro hattı ihalesi', ['TR'], ['tr'], 6],
    [null, ['US', 'BE'], ['en'], 2],
    ['EU rules for short-term rentals', ['BE', 'DE'], ['en', 'de'], 7],
    ['Anadolu’da kuraklık ve sulama desteği', ['TR'], ['tr'], 3],
    ['Senate farm bill', ['US'], ['en'], 5],
    ['Streit um das Heizungsgesetz', ['DE'], ['de'], 4],
    ['Üniversite sınavı düzenlemesi', ['TR'], ['tr'], 2],
  ] as const
).map(([title, countries, languages, articleCount], i) => ({
  id: `00000000-0000-4000-b000-${String(i + 1).padStart(12, '0')}`,
  title,
  articleCount,
  firstSeenAt: new Date(START - (i + 24) * 60 * 60_000).toISOString(),
  lastSeenAt: new Date(START - i * 90 * 60_000).toISOString(),
  countries: [...countries],
  languages: [...languages],
}));

/** Answers GET /events like the API does (countries, languages, limit, cursor) from DEMO_EVENTS. */
export function demoEventsPage(url: URL): EventPage {
  const countries = list(url.searchParams.get('countries'));
  const languages = list(url.searchParams.get('languages'));
  const items = DEMO_EVENTS.filter(
    (e) =>
      (!countries || e.countries.some((c) => countries.includes(c))) &&
      (!languages || e.languages.some((l) => languages.includes(l))),
  );
  const limit = whole(url.searchParams.get('limit'), 1, 20);
  const offset = whole(url.searchParams.get('cursor'), 0, 0);
  const end = offset + limit;
  return {
    items: items.slice(offset, end).map(({ id, title, articleCount, firstSeenAt, lastSeenAt }) => ({
      id,
      title,
      articleCount,
      firstSeenAt,
      lastSeenAt,
    })),
    nextCursor: end < items.length ? String(end) : null,
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A fetch for the API client that serves the sample data after a short, realistic delay. */
export const demoFetch: typeof fetch = async (input, init) => {
  const url = new URL(
    typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
  );
  await new Promise((resolve) => setTimeout(resolve, 400));
  if (url.pathname.endsWith('/feed')) return json(demoFeedPage(url));
  if (url.pathname.endsWith('/axes')) return json({ axes: DEMO_AXES });
  if (url.pathname.endsWith('/events')) return json(demoEventsPage(url));
  if (url.pathname.endsWith('/sources')) {
    if (init?.method !== 'POST') return json({ sources: demoSources(url) });
    const result = demoAddSource(JSON.parse(String(init.body)) as AddSourceRequest);
    return json(result.body, result.status);
  }
  if (url.pathname.endsWith('/score')) {
    return json({ error: 'unavailable', message: 'Scoring needs a server' }, 503);
  }
  const articleId = /\/articles\/([^/]+)$/.exec(url.pathname)?.[1];
  const article = articleId ? demoArticle(decodeURIComponent(articleId)) : undefined;
  if (article) return json(article);
  return json({ error: 'not_found', message: 'Not found' }, 404);
};

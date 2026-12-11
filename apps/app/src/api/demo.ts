// Sample stories for builds with no API to talk to, such as PR previews before the
// beta server exists. They go through the real API client (and its zod checks) via
// a fake fetch, so the app behaves as it would against GET /feed, GET /articles/{id},
// GET/POST /sources, GET /axes, GET /events and GET /events/{id}.
// Every headline here is made up; the feed shows a banner saying so.
import {
  AXIS_IDS,
  BLINDSPOT_MIN_SCORED,
  BLINDSPOT_SHARE,
  SPREAD_BINS,
  type AddSourceRequest,
  type Article,
  type ArticleDetail,
  type Axis,
  type EventAxisSpread,
  type EventDetail,
  type EventPage,
  type EventSummary,
  type FeedItem,
  type FeedPage,
  type Source,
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

/**
 * Where each demo event's coverage leans on each axis (economic, social, government
 * alignment), in DEMO_EVENTS order. Strong leans on events with five or more articles give
 * the compare screen blindspots to show; leans near 0 spread coverage over both sides.
 */
const EVENT_LEANS: readonly (readonly [number, number, number])[] = [
  [0.1, 0.2, 0.7],
  [-0.2, -0.1, 0],
  [0, 0.3, 0.5],
  [0.1, 0, -0.1],
  [-0.7, 0, 0.1],
  [0.2, 0.4, -0.3],
  [0, 0.1, 0],
  [-0.3, -0.2, -0.5],
  [0.2, 0.5, 0.3],
];

/** How far each member article sits from its event's lean, cycled through by position. */
const OFFSETS = [-0.4, 0.3, -0.15, 0.45, 0.05, -0.3, 0.2, -0.05, 0.35];

const clampAxis = (v: number) => Math.round(Math.min(1, Math.max(-1, v)) * 100) / 100;

/** Same fifths as the API's spread: [-1, -0.6), [-0.6, -0.2), [-0.2, 0.2), [0.2, 0.6), [0.6, 1]. */
const fifth = (v: number) => [-0.6, -0.2, 0.2, 0.6].filter((edge) => v >= edge).length;

/** Spread and blindspot per axis, computed as GET /events/{id} does (apps/api/src/spread.ts). */
function demoSpread(articles: readonly FeedItem[]): EventAxisSpread[] {
  return AXIS_IDS.map((axis) => {
    const counts = Array.from({ length: SPREAD_BINS }, () => 0);
    for (const article of articles) {
      const score = article.scores.find((s) => s.axis === axis)?.score;
      if (score !== null && score !== undefined) counts[fifth(score)]! += 1;
    }
    const scoredCount = counts.reduce((sum, n) => sum + n, 0);
    const shares = counts.map((n) => (scoredCount > 0 ? n / scoredCount : 0));
    const enough = scoredCount >= BLINDSPOT_MIN_SCORED;
    const thinNegative = enough && shares[0]! + shares[1]! < BLINDSPOT_SHARE;
    const thinPositive = enough && shares[3]! + shares[4]! < BLINDSPOT_SHARE;
    const blindspot =
      thinNegative && thinPositive
        ? 'both'
        : thinNegative
          ? 'negative'
          : thinPositive
            ? 'positive'
            : null;
    return { axis, scoredCount, shares, blindspot };
  });
}

/**
 * Answers GET /events/{id} like the API does (limit, cursor), or undefined for an unknown id.
 * Members are the event's `articleCount` newest samples from its countries and languages,
 * with made-up scores on every axis so the compare screen has a spread to show.
 */
export function demoEvent(id: string, url: URL): EventDetail | undefined {
  const index = DEMO_EVENTS.findIndex((e) => e.id === id);
  if (index < 0) return undefined;
  const { countries, languages, ...summary } = DEMO_EVENTS[index]!;
  const leans = EVENT_LEANS[index]!;
  const members: FeedItem[] = demoArticles
    .filter((a) => countries.includes(a.country) && languages.includes(a.language))
    .slice(0, summary.articleCount)
    .map((a, i) => ({
      ...a,
      source: demoSourceOf(a),
      scores: AXIS_IDS.map((axis, j) => {
        const score = clampAxis(leans[j]! + OFFSETS[(i + 2 * j) % OFFSETS.length]!);
        return {
          axis,
          score,
          confidence: 0.7,
          low: clampAxis(score - 0.15),
          high: clampAxis(score + 0.15),
          scorerVersion: 'blend@demo',
          calibrated: false,
        };
      }),
    }));
  const spread = demoSpread(members);
  const limit = whole(url.searchParams.get('limit'), 1, 50);
  const offset = whole(url.searchParams.get('cursor'), 0, 0);
  const end = offset + limit;
  return {
    ...summary,
    articleCount: members.length,
    articles: members.slice(offset, end),
    nextCursor: end < members.length ? String(end) : null,
    spread,
    blindspot: spread.some((s) => s.blindspot !== null),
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
  const eventId = /\/events\/([^/]+)$/.exec(url.pathname)?.[1];
  const event = eventId ? demoEvent(decodeURIComponent(eventId), url) : undefined;
  if (event) return json(event);
  return json({ error: 'not_found', message: 'Not found' }, 404);
};

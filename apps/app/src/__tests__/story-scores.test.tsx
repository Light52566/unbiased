import type { ArticleAxisScore, ArticleDetail, RelativeScore, Source } from '@unbiased/shared';
import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';

import { apiBaseUrl } from '@/api/client';
import { DEMO_AXES } from '@/api/demo';
import RootLayout from '@/app/_layout';
import StoryScreen from '@/app/story/[id]';
import { updateAxisPrefs } from '@/axes/useAxisPrefs';
import { resources, setLocale } from '@/i18n';
import { serializePrefs } from '@/sources/prefs';
import { writeStored } from '@/sources/storage';
import { availableScales, hasScores, meterData, selectedScores } from '@/story/scores';
import { makeArticle } from '@/test-utils/mockFeed';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'en', languageTag: 'en-US' }],
}));

const en = resources.en.story.scores;
const tr = resources.tr.story.scores;
const routes = { _layout: RootLayout, 'story/[id]': StoryScreen };

const peers = (overrides: Partial<RelativeScore> = {}): RelativeScore => ({
  relative: 0.3,
  median: 0.1,
  percentile: 90,
  label: 'much_higher',
  peerCount: 5,
  ...overrides,
});

function axisScore(
  axis: ArticleAxisScore['axis'],
  overrides: Partial<ArticleAxisScore> = {},
): ArticleAxisScore {
  return {
    axis,
    score: 0.4,
    confidence: 0.8,
    low: 0.2,
    high: 0.6,
    scorerVersion: 'blend@1.0.0+abc',
    calibrated: true,
    disagreement: null,
    evidence: [],
    relative: { event: null, feed: null, outlet: null },
    ...overrides,
  };
}

const unscored = (axis: ArticleAxisScore['axis']) =>
  axisScore(axis, {
    score: null,
    confidence: null,
    low: null,
    high: null,
    scorerVersion: null,
    calibrated: null,
  });

describe('story score logic', () => {
  it('knows when an article has no scores yet', () => {
    expect(hasScores([unscored('economic'), unscored('social')])).toBe(false);
    expect(hasScores([unscored('economic'), axisScore('social')])).toBe(true);
  });

  it('keeps only the axes the reader picked', () => {
    const scores = [axisScore('economic'), axisScore('social'), axisScore('government_alignment')];
    expect(selectedScores(scores, ['government_alignment']).map((s) => s.axis)).toEqual([
      'government_alignment',
    ]);
  });

  it('offers only the peer sets that have figures, event first', () => {
    const scores = [
      axisScore('economic', { relative: { event: null, feed: null, outlet: peers() } }),
      axisScore('social', { relative: { event: peers(), feed: null, outlet: null } }),
    ];
    expect(availableScales(scores)).toEqual(['global', 'event', 'outlet']);
    expect(availableScales([axisScore('economic')])).toEqual(['global']);
  });

  it('centres a relative meter on the peer median', () => {
    const score = axisScore('economic', {
      relative: { event: peers(), feed: null, outlet: null },
    });
    expect(meterData(score, 'global')).toEqual({
      axis: 'economic',
      value: 0.4,
      band: { low: 0.2, high: 0.6 },
      calibrated: true,
    });
    const relative = meterData(score, 'event');
    expect(relative?.value).toBeCloseTo(0.3);
    expect(relative?.band?.low).toBeCloseTo(0.1);
    expect(relative?.band?.high).toBeCloseTo(0.5);
    expect(meterData(score, 'outlet')).toBeNull();
  });

  it('clamps a relative score beyond the axis and treats a null calibration as uncalibrated', () => {
    const score = axisScore('social', {
      score: 0.9,
      low: 0.8,
      high: 1,
      calibrated: null,
      relative: { event: null, feed: null, outlet: peers({ relative: 1.7, median: -0.8 }) },
    });
    expect(meterData(score, 'outlet')).toMatchObject({
      value: 1,
      band: { low: 1, high: 1 },
      calibrated: false,
    });
    expect(meterData(unscored('social'), 'global')).toBeNull();
  });
});

/**
 * A fake API: GET /axes, GET /sources (lists `sources`) and GET /articles/{id}, which
 * answers `withFeed` when the request carries the reader's `sourceIds`.
 */
function mockStory(
  detail: ArticleDetail,
  { sources = [], withFeed = detail }: { sources?: Source[]; withFeed?: ArticleDetail } = {},
) {
  const respond = (body: unknown) =>
    ({ ok: true, status: 200, json: async () => body }) as Response;
  const fetchMock = jest.fn(async (url: string) => {
    if (url === `${apiBaseUrl}/axes`) return respond({ axes: DEMO_AXES });
    if (url === `${apiBaseUrl}/sources`) return respond({ sources });
    return respond(url.includes('sourceIds=') ? withFeed : detail);
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

const articleUrls = (fetchMock: jest.Mock) =>
  fetchMock.mock.calls.map(([url]) => url as string).filter((url) => url.includes('/articles/'));

const source = (n: number, overrides: Partial<Source> = {}): Source => ({
  id: `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`,
  name: `Source ${n}`,
  url: `https://example.com/${n}`,
  country: 'US',
  language: 'en',
  ownership: null,
  isCurated: true,
  ...overrides,
});

function makeDetail(n: number, overrides: Partial<ArticleDetail> = {}): ArticleDetail {
  const article = makeArticle(n);
  return {
    ...article,
    source: { id: article.sourceId, name: 'Example Times', url: 'https://example.com' },
    scores: [],
    ...overrides,
  };
}

const storyUrl = (n: number) => `/story/${makeArticle(n).id}`;

afterEach(async () => {
  await act(() => setLocale('en'));
});

describe('story screen scores', () => {
  it('says the story is not scored yet, without loading the axes', async () => {
    const fetchMock = mockStory(
      makeDetail(1, { scores: [unscored('economic'), unscored('social')] }),
    );
    await renderRouter(routes, { initialUrl: storyUrl(1) });

    expect(await screen.findByText(en.empty)).toBeTruthy();
    expect(screen.queryByTestId('bias-meter')).toBeNull();
    expect(fetchMock.mock.calls.map(([url]) => url)).not.toContain(`${apiBaseUrl}/axes`);
  });

  it('says a sports story is never scored, in Turkish too, without an error (#846)', async () => {
    mockStory(makeDetail(1, { unscoredTopic: 'sports', scores: [unscored('economic')] }));
    await renderRouter(routes, { initialUrl: storyUrl(1) });

    expect(await screen.findByText(en.unscoredTopic.sports)).toBeTruthy();
    expect(screen.queryByText(en.empty)).toBeNull();
    expect(screen.queryByTestId('bias-meter')).toBeNull();

    await act(() => setLocale('tr'));
    expect(await screen.findByText(tr.unscoredTopic.sports)).toBeTruthy();
  });

  it('falls back to a general note for another never-scored topic', async () => {
    mockStory(makeDetail(1, { unscoredTopic: 'weather', scores: [unscored('economic')] }));
    await renderRouter(routes, { initialUrl: storyUrl(1) });

    expect(await screen.findByText(en.unscoredTopic.other)).toBeTruthy();
  });

  it('shows a meter per picked axis and switches to the event scale', async () => {
    mockStory(
      makeDetail(1, {
        scores: [
          axisScore('economic', { relative: { event: peers(), feed: null, outlet: null } }),
          axisScore('social'),
          unscored('government_alignment'),
        ],
      }),
    );
    await renderRouter(routes, { initialUrl: storyUrl(1) });

    expect(await screen.findAllByTestId('bias-meter')).toHaveLength(2);
    expect(screen.getByText(en.noScore)).toBeTruthy();
    expect(screen.queryByText(en.uncalibratedNote)).toBeNull();
    expect(screen.queryByText(en.scales.feed)).toBeNull();

    await fireEvent.press(screen.getByRole('radio', { name: en.scales.event }));

    expect(screen.getAllByTestId('bias-meter')).toHaveLength(1);
    expect(screen.getByText('Well toward Right compared with 5 other articles')).toBeTruthy();
    expect(screen.getByText(en.noPeers)).toBeTruthy();
  });

  it('hides axes the reader switched off', async () => {
    mockStory(makeDetail(1, { scores: [axisScore('economic'), axisScore('social')] }));
    await act(() => updateAxisPrefs(() => ({ hidden: ['economic'] })));
    await renderRouter(routes, { initialUrl: storyUrl(1) });

    expect(await screen.findAllByTestId('bias-meter')).toHaveLength(1);
    expect(screen.queryByText('Economic')).toBeNull();
    expect(screen.getByText('Social')).toBeTruthy();
  });

  it('labels uncalibrated scores on a Turkish story in Turkish', async () => {
    await act(() => setLocale('tr'));
    mockStory(
      makeDetail(2, {
        title: 'Meclis bütçeyi kabul etti',
        language: 'tr',
        country: 'TR',
        source: { id: makeArticle(2).sourceId, name: 'Örnek Haber', url: 'https://example.com.tr' },
        scores: [
          axisScore('government_alignment', {
            score: 0.7,
            calibrated: false,
            relative: {
              event: null,
              feed: null,
              outlet: peers({ relative: -0.2, label: 'lower', peerCount: 1 }),
            },
          }),
        ],
      }),
    );
    await act(() => updateAxisPrefs(() => ({ hidden: ['economic', 'social'] })));
    await renderRouter(routes, { initialUrl: storyUrl(2) });

    expect(await screen.findByText('Hükümete yakınlık')).toBeTruthy();
    expect(screen.getByText(tr.title)).toBeTruthy();
    expect(screen.getByText('Kalibre edilmedi')).toBeTruthy();
    expect(screen.getByText(tr.uncalibratedNote)).toBeTruthy();

    await fireEvent.press(screen.getByRole('radio', { name: tr.scales.outlet }));

    expect(screen.getByText('1 başka habere göre biraz Muhalif yönünde')).toBeTruthy();
  });

  it('lists the quotes behind each axis score, and nothing for an axis without them', async () => {
    mockStory(
      makeDetail(1, {
        scores: [
          axisScore('economic', {
            evidence: [
              { start: 0, end: 18, quote: 'Taxes will be cut.' },
              { start: 40, end: 63, quote: 'Unions oppose the plan.' },
            ],
          }),
          axisScore('social'),
        ],
      }),
    );
    await renderRouter(routes, { initialUrl: storyUrl(1) });

    expect(await screen.findByText('Quotes behind the Economic score')).toBeTruthy();
    expect(screen.getByText('“Taxes will be cut.”')).toBeTruthy();
    expect(screen.getByText('“Unions oppose the plan.”')).toBeTruthy();
    expect(screen.queryByTestId('evidence-social')).toBeNull();
  });

  it('shows a Turkish story’s stored quotes under the meter in Turkish', async () => {
    await act(() => setLocale('tr'));
    // Offsets are the worker's (Python code points); the app shows the stored quote as is.
    const quote = 'Muhalefet bütçeyi “halkı yoksullaştıran” bir plan olarak niteledi.';
    mockStory(
      makeDetail(2, {
        title: 'Meclis bütçeyi kabul etti',
        language: 'tr',
        country: 'TR',
        source: { id: makeArticle(2).sourceId, name: 'Örnek Haber', url: 'https://example.com.tr' },
        scores: [
          axisScore('government_alignment', {
            evidence: [{ start: 120, end: 120 + quote.length, quote }],
            relative: { event: null, feed: null, outlet: peers({ label: 'lower', peerCount: 1 }) },
          }),
        ],
      }),
    );
    await act(() => updateAxisPrefs(() => ({ hidden: ['economic', 'social'] })));
    await renderRouter(routes, { initialUrl: storyUrl(2) });

    expect(await screen.findByText('Hükümete yakınlık puanının dayandığı alıntılar')).toBeTruthy();
    expect(screen.getByText(`“${quote}”`)).toBeTruthy();

    // The quotes stay when the reader switches to a relative scale.
    await fireEvent.press(screen.getByRole('radio', { name: tr.scales.outlet }));
    expect(screen.getByText(`“${quote}”`)).toBeTruthy();
  });

  it('shows the story first, then asks again with the feed sources and offers the feed scale', async () => {
    const daily = source(1, { name: 'Sample Daily' });
    const plain = makeDetail(1, { scores: [axisScore('economic')] });
    const fetchMock = mockStory(plain, {
      sources: [daily, source(2, { country: 'TR', language: 'tr' })],
      withFeed: makeDetail(1, {
        scores: [
          axisScore('economic', {
            relative: { event: null, feed: peers({ peerCount: 12 }), outlet: null },
          }),
        ],
      }),
    });
    await renderRouter(routes, { initialUrl: storyUrl(1) });

    // The predefined list for the US is the one US source.
    expect(await screen.findByRole('radio', { name: en.scales.feed })).toBeTruthy();
    const article = `${apiBaseUrl}/articles/${makeArticle(1).id}`;
    expect(articleUrls(fetchMock).at(-1)).toBe(`${article}?sourceIds=${daily.id}`);
    expect(articleUrls(fetchMock).every((url) => url.startsWith(article))).toBe(true);

    await fireEvent.press(screen.getByRole('radio', { name: en.scales.feed }));

    expect(screen.getByText('Well toward Right compared with 12 other articles')).toBeTruthy();
  });

  it('does not offer the feed scale when the feed has no peers for the story', async () => {
    const fetchMock = mockStory(makeDetail(1, { scores: [axisScore('economic')] }), {
      sources: [source(1)],
    });
    await renderRouter(routes, { initialUrl: storyUrl(1) });

    expect(await screen.findAllByTestId('bias-meter')).toHaveLength(1);
    await screen.findByText(en.title);
    expect(articleUrls(fetchMock).at(-1)).toContain(`?sourceIds=${source(1).id}`);
    expect(screen.queryByRole('radio', { name: en.scales.feed })).toBeNull();
  });

  it('sends a Turkish reader’s chosen sources and offers the feed scale in Turkish', async () => {
    await act(() => setLocale('tr'));
    const haber = source(2, { name: 'Örnek Haber', country: 'TR', language: 'tr' });
    const gazete = source(3, { name: 'Örnek Gazete', country: 'TR', language: 'tr' });
    await writeStored(serializePrefs({ off: [gazete.id], on: [], custom: [], region: 'TR' }));
    const turkish = (feed: RelativeScore | null) =>
      makeDetail(2, {
        title: 'Meclis bütçeyi kabul etti',
        language: 'tr',
        country: 'TR',
        source: { id: haber.id, name: 'Örnek Haber', url: 'https://example.com.tr' },
        scores: [
          axisScore('government_alignment', {
            relative: { event: null, feed, outlet: null },
          }),
        ],
      });
    const fetchMock = mockStory(turkish(null), {
      sources: [source(1), haber, gazete],
      withFeed: turkish(peers({ label: 'lower', relative: -0.2, peerCount: 3 })),
    });
    await act(() => updateAxisPrefs(() => ({ hidden: ['economic', 'social'] })));
    await renderRouter(routes, { initialUrl: storyUrl(2) });

    await fireEvent.press(await screen.findByRole('radio', { name: tr.scales.feed }));

    expect(articleUrls(fetchMock).at(-1)).toBe(
      `${apiBaseUrl}/articles/${makeArticle(2).id}?sourceIds=${haber.id}`,
    );
    expect(screen.getByText('Meclis bütçeyi kabul etti')).toBeTruthy();
    expect(screen.getByText('3 başka habere göre biraz Muhalif yönünde')).toBeTruthy();
  });

  it('shows which model scored each axis and the score of every model, in Turkish', async () => {
    await act(() => setLocale('tr'));
    mockStory(
      makeDetail(2, {
        language: 'tr',
        country: 'TR',
        scores: [
          axisScore('economic', {
            basis: 'llm',
            models: [
              { kind: 'llm', scorerVersion: 'llm-rubric@1.3.0+abc', score: -0.4, confidence: 0.7 },
              {
                kind: 'classifier',
                scorerVersion: 'clf-berturk@1.0.0+d',
                score: 0.24,
                confidence: 0.5,
              },
            ],
          }),
          axisScore('government_alignment', {
            basis: 'classifier',
            models: [
              {
                kind: 'classifier',
                scorerVersion: 'clf-berturk@1.0.0+d',
                score: 0.3,
                confidence: 0.5,
              },
            ],
          }),
          axisScore('social'), // a blend from before #694: no note
        ],
      }),
    );
    await renderRouter(routes, { initialUrl: storyUrl(2) });

    expect(await screen.findByText(tr.scoredBy.llm)).toBeTruthy();
    expect(
      screen.getByText('Model puanları: Claude (LLM) −0.40 · BERTurk (BERT) +0.24'),
    ).toBeTruthy();
    expect(screen.getByText(tr.scoredBy.classifier)).toBeTruthy();
    expect(screen.getByText('Model puanları: BERTurk (BERT) +0.30')).toBeTruthy();
    expect(screen.queryByTestId('scored-by-social')).toBeNull();
  });
});

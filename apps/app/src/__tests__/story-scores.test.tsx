import type { ArticleAxisScore, ArticleDetail, RelativeScore } from '@unbiased/shared';
import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';

import { apiBaseUrl } from '@/api/client';
import { DEMO_AXES } from '@/api/demo';
import RootLayout from '@/app/_layout';
import StoryScreen from '@/app/story/[id]';
import { updateAxisPrefs } from '@/axes/useAxisPrefs';
import { resources, setLocale } from '@/i18n';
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

function mockStory(detail: ArticleDetail) {
  const respond = (body: unknown) =>
    ({ ok: true, status: 200, json: async () => body }) as Response;
  const fetchMock = jest.fn(async (url: string) =>
    url === `${apiBaseUrl}/axes` ? respond({ axes: DEMO_AXES }) : respond(detail),
  );
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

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
});

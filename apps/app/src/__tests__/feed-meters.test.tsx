import type { FeedAxisScore } from '@unbiased/shared';
import { act, renderRouter, screen } from 'expo-router/testing-library';

import { apiBaseUrl } from '@/api/client';
import { DEMO_AXES } from '@/api/demo';
import TabsLayout from '@/app/(tabs)/_layout';
import FeedScreen from '@/app/(tabs)/index';
import RootLayout from '@/app/_layout';
import { updateAxisPrefs } from '@/axes/useAxisPrefs';
import { anyScored, feedMeters } from '@/feed/meters';
import { resources, setLocale } from '@/i18n';
import { makeArticle, mockFeedPages } from '@/test-utils/mockFeed';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'en', languageTag: 'en-US' }],
}));

const routes = { _layout: RootLayout, '(tabs)/_layout': TabsLayout, '(tabs)/index': FeedScreen };

function axisScore(
  axis: FeedAxisScore['axis'],
  overrides: Partial<FeedAxisScore> = {},
): FeedAxisScore {
  return {
    axis,
    score: 0.4,
    confidence: 0.8,
    low: 0.2,
    high: 0.6,
    scorerVersion: 'blend@1.0.0+abc',
    calibrated: true,
    ...overrides,
  };
}

const unscored = (axis: FeedAxisScore['axis']) =>
  axisScore(axis, {
    score: null,
    confidence: null,
    low: null,
    high: null,
    scorerVersion: null,
    calibrated: null,
  });

afterEach(async () => {
  await act(() => setLocale('en'));
});

describe('feed meter logic', () => {
  it('makes a meter per scored axis the app knows', () => {
    const meters = feedMeters(
      [axisScore('economic', { calibrated: false }), unscored('social')],
      DEMO_AXES,
    );
    expect(meters).toEqual([
      {
        axis: DEMO_AXES.find((a) => a.id === 'economic'),
        value: 0.4,
        band: { low: 0.2, high: 0.6 },
        calibrated: false,
      },
    ]);
    expect(feedMeters([axisScore('social')], [])).toEqual([]);
  });

  it('knows when no item on the page is scored', () => {
    expect(anyScored([makeArticle(1, { scores: [unscored('economic')] }), makeArticle(2)])).toBe(
      false,
    );
    expect(anyScored([makeArticle(1, { scores: [axisScore('social')] })])).toBe(true);
  });
});

describe('feed cards with bias meters', () => {
  it('shows no meters and does not load the axes when nothing is scored', async () => {
    const fetchMock = mockFeedPages({
      items: [makeArticle(1, { scores: [unscored('economic')] })],
      nextCursor: null,
    });
    await renderRouter(routes, { initialUrl: '/' });

    expect(await screen.findByText('Story 1')).toBeTruthy();
    expect(screen.queryByTestId('bias-meter')).toBeNull();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([`${apiBaseUrl}/feed?limit=20`]);
  });

  it('shows a meter per picked axis on each scored card', async () => {
    mockFeedPages({
      items: [
        makeArticle(1, { scores: [axisScore('economic'), axisScore('social')] }),
        makeArticle(2, { scores: [unscored('economic')] }),
      ],
      nextCursor: null,
    });
    await act(() => updateAxisPrefs(() => ({ hidden: ['social'] })));
    await renderRouter(routes, { initialUrl: '/' });

    expect(await screen.findAllByTestId('bias-meter')).toHaveLength(1);
    expect(screen.getByText('Economic')).toBeTruthy();
    expect(screen.queryByText('Social')).toBeNull();
  });

  it('labels an uncalibrated score on a Turkish story in Turkish', async () => {
    await act(() => setLocale('tr'));
    mockFeedPages({
      items: [
        makeArticle(2, {
          title: 'Meclis bütçeyi kabul etti',
          language: 'tr',
          country: 'TR',
          scores: [
            unscored('economic'),
            unscored('social'),
            axisScore('government_alignment', { score: 0.7, calibrated: false }),
          ],
        }),
      ],
      nextCursor: null,
    });
    await renderRouter(routes, { initialUrl: '/' });

    expect(await screen.findByText('Hükümete yakınlık')).toBeTruthy();
    expect(screen.getByText('Meclis bütçeyi kabul etti')).toBeTruthy();
    expect(screen.getAllByTestId('bias-meter')).toHaveLength(1);
    expect(screen.getByText('Kalibre edilmedi')).toBeTruthy();
  });

  it('shows Turkish tags instead of meters when the reader picked tags', async () => {
    await act(() => setLocale('tr'));
    mockFeedPages({
      items: [
        makeArticle(6, {
          title: 'Merkez Bankası faizi sabit tuttu',
          language: 'tr',
          country: 'TR',
          scores: [
            axisScore('economic', { score: -0.7 }),
            axisScore('social', { score: 0.1 }),
            axisScore('government_alignment', { score: 0.3, calibrated: false }),
          ],
        }),
        makeArticle(7, { scores: [unscored('economic')] }),
      ],
      nextCursor: null,
    });
    await act(() => updateAxisPrefs(() => ({ hidden: [], display: 'tags' })));
    await renderRouter(routes, { initialUrl: '/' });

    const tags = resources.tr.axes.tags;
    expect(await screen.findByText(tags.economic.farNegative)).toBeTruthy();
    expect(screen.getByText(tags.social.centre)).toBeTruthy();
    expect(
      screen.getByLabelText('Hükümete yakınlık: Hükümet yanlısı. Kalibre edilmedi'),
    ).toBeTruthy();
    expect(screen.queryByTestId('bias-meter')).toBeNull();
    // The unscored story shows no tags, as it shows no meters.
    expect(screen.getAllByTestId('bias-tags')).toHaveLength(1);
  });

  it('says a Turkish card was scored by BERT while the LLM has not scored it', async () => {
    await act(() => setLocale('tr'));
    mockFeedPages({
      items: [
        makeArticle(3, {
          title: 'Bakan yeni paketi açıkladı',
          language: 'tr',
          country: 'TR',
          scores: [
            unscored('economic'),
            unscored('social'),
            axisScore('government_alignment', { score: 0.3, basis: 'classifier' }),
          ],
        }),
        makeArticle(4, { scores: [axisScore('economic', { basis: 'llm' })] }),
        makeArticle(5, { scores: [axisScore('social')] }), // a blend from before #694
      ],
      nextCursor: null,
    });
    await renderRouter(routes, { initialUrl: '/' });

    expect(await screen.findByText(resources.tr.feed.scoredBy.classifier)).toBeTruthy();
    expect(screen.getAllByTestId('story-card-note').map((n) => n.props.children)).toEqual([
      resources.tr.feed.scoredBy.classifier,
      resources.tr.feed.scoredBy.llm,
    ]);
  });
});

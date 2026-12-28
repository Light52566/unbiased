import type { ScoreSnippetResponse, SnippetAxisScore } from '@unbiased/shared';
import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';

import { apiBaseUrl } from '@/api/client';
import { DEMO_AXES } from '@/api/demo';
import RootLayout from '@/app/_layout';
import ScoreScreen from '@/app/(tabs)/score';
import { resources, setLocale } from '@/i18n';
import { fakeAuth } from '@/test-utils/fakeAuth';
import { highlightSegments, locateSpan } from '@/score/highlight';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'en', languageTag: 'en-US' }],
}));

const en = resources.en.score;
const tr = resources.tr.score;
const routes = { _layout: RootLayout, score: ScoreScreen };

function axisScore(
  axis: SnippetAxisScore['axis'],
  overrides: Partial<SnippetAxisScore> = {},
): SnippetAxisScore {
  return {
    axis,
    score: 0.4,
    confidence: 0.7,
    low: 0.1,
    high: 0.7,
    evidence: [],
    scorerVersion: 'llm-rubric@1.0.0',
    calibrated: true,
    ...overrides,
  };
}

/**
 * A fake API: POST /score answering `status` with `body` and `headers`, and GET /axes
 * answering with the demo axes, or with `axes()` when given (to make it hang or fail).
 */
function mockScore(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
  axes?: () => Promise<Response>,
) {
  const respond = (code: number, json: unknown, h: Record<string, string> = {}) =>
    ({
      ok: code < 400,
      status: code,
      headers: new Headers(h),
      json: async () => json,
    }) as Response;
  const fetchMock = jest.fn(async (url: string) =>
    url === `${apiBaseUrl}/axes`
      ? (axes?.() ?? respond(200, { axes: DEMO_AXES }))
      : respond(status, body, headers),
  );
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

async function scoreText(text: string, strings: typeof en) {
  await renderRouter(routes, { initialUrl: '/score' });
  await fireEvent.changeText(await screen.findByLabelText(strings.inputLabel), text);
  await fireEvent.press(screen.getByRole('button', { name: strings.submit }));
}

/** The API of a server with sign-in on: `used` of 100 free words are spent. */
function mockAccounts(used: number, scoreStatus = 200) {
  const respond = (json: unknown, status = 200) =>
    ({ ok: status < 400, status, headers: new Headers(), json: async () => json }) as Response;
  const fetchMock = jest.fn(async (url: string, _init?: RequestInit) => {
    if (url.endsWith('/auth/providers')) {
      return respond({ emailLink: true, apple: false, google: false });
    }
    if (url.endsWith('/me/usage')) {
      return respond({
        plan: { id: 'free', snippetWordsPerMonth: 100, customSources: 0, allSources: false },
        customSources: { used: 0, limit: 0 },
        snippetWords: { used, limit: 100, resetsAt: '2027-01-01T00:00:00.000Z' },
      });
    }
    if (url.endsWith('/score')) return respond({ error: 'plan_limit_reached' }, scoreStatus);
    return respond({}, 404);
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

afterEach(async () => {
  await act(() => setLocale('en'));
});

describe('evidence highlighting', () => {
  it('uses UTF-16 offsets as string indices past an emoji', () => {
    const text = '🔥 Taxes will be cut.';
    // The emoji is two UTF-16 units, so the quote starts at 3; the API sends these offsets.
    const span = { start: 3, end: 21, quote: 'Taxes will be cut.' };
    expect(text.slice(span.start, span.end)).toBe(span.quote);
    expect(locateSpan(text, span)).toEqual([3, 21]);
  });

  it('falls back to finding the quote, and skips a quote not in the text', () => {
    const text = 'Vergiler düşecek. Sendikalar karşı.';
    expect(locateSpan(text, { start: 0, end: 4, quote: 'Sendikalar' })).toEqual([18, 28]);
    expect(locateSpan(text, { start: 0, end: 4, quote: 'absent' })).toBeNull();
  });

  it('merges overlapping quotes into one highlighted run', () => {
    expect(
      highlightSegments('abcdefgh', [
        { start: 1, end: 4, quote: 'bcd' },
        { start: 3, end: 6, quote: 'def' },
      ]),
    ).toEqual([
      { text: 'a', highlighted: false },
      { text: 'bcdef', highlighted: true },
      { text: 'gh', highlighted: false },
    ]);
  });
});

describe('score screen', () => {
  it('scores an English snippet with an emoji and highlights the quote', async () => {
    const text = '🔥 Taxes will be cut. Unions oppose it.';
    const result: ScoreSnippetResponse = {
      language: 'en',
      country: 'ZZ',
      words: 7,
      scores: [
        axisScore('economic', { evidence: [{ start: 3, end: 21, quote: 'Taxes will be cut.' }] }),
        axisScore('social', { calibrated: false }),
      ],
    };
    const fetchMock = mockScore(200, result);
    await scoreText(text, en);

    expect(await screen.findAllByTestId('bias-meter')).toHaveLength(2);
    expect(screen.getByTestId('evidence-highlight')).toHaveTextContent('Taxes will be cut.');
    expect(screen.getByText(en.evidence)).toBeTruthy();
    expect(screen.getByText(en.uncalibratedNote)).toBeTruthy();
    const call = fetchMock.mock.calls.find(([url]) => url === `${apiBaseUrl}/score`) as unknown[];
    expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({ text });
  });

  it('scores a Turkish snippet in Turkish', async () => {
    await act(() => setLocale('tr'));
    const text = 'Hükümet yeni bütçeyi açıkladı. Muhalefet tepki gösterdi.';
    mockScore(200, {
      language: 'tr',
      country: 'TR',
      words: 7,
      scores: [
        axisScore('government_alignment', {
          score: 0.6,
          calibrated: false,
          evidence: [{ start: 0, end: 30, quote: 'Hükümet yeni bütçeyi açıkladı.' }],
        }),
      ],
    });
    await scoreText(text, tr);

    expect(await screen.findByText('Hükümete yakınlık')).toBeTruthy();
    expect(screen.getByTestId('evidence-highlight')).toHaveTextContent(
      'Hükümet yeni bütçeyi açıkladı.',
    );
    expect(screen.getByText(tr.uncalibratedNote)).toBeTruthy();
  });

  it('asks politely to wait when rate limited, with the Retry-After seconds', async () => {
    mockScore(429, { error: 'rate_limited', message: 'Too many' }, { 'Retry-After': '30' });
    await scoreText('Taxes will be cut.', en);

    expect(await screen.findByText(en.rateLimitedIn_other.replace('{{count}}', '30'))).toBeTruthy();
    expect(screen.queryByTestId('bias-meter')).toBeNull();
  });

  it('says scoring is unavailable when the server has no scorer, in Turkish', async () => {
    await act(() => setLocale('tr'));
    mockScore(503, { error: 'unavailable', message: 'No key' });
    await scoreText('Vergiler düşecek.', tr);

    expect(await screen.findByText(tr.unavailable)).toBeTruthy();
  });

  it('says to try again in a minute when the scorer is busy, in Turkish', async () => {
    await act(() => setLocale('tr'));
    mockScore(503, { error: 'scorer_busy', message: 'Busy' });
    await scoreText('Vergiler düşecek.', tr);

    expect(await screen.findByText(tr.busy)).toBeTruthy();
  });

  it('asks a signed-out reader to sign in where accounts are on', async () => {
    mockAccounts(0);
    await renderRouter(routes, { initialUrl: '/score' });
    expect(await screen.findByText(en.accountRequired)).toBeTruthy();
    expect(screen.getByRole('link', { name: resources.en.auth.signIn })).toBeTruthy();
    await fireEvent.changeText(screen.getByLabelText(en.inputLabel), 'Taxes will be cut.');
    const button = screen.getByRole('button', { name: en.submit });
    expect(button.props.accessibilityState.disabled).toBe(true);
  });

  it('shows the words left and stops a text that is too long for them', async () => {
    fakeAuth.signIn('ayse@example.org');
    mockAccounts(97);
    await renderRouter(routes, { initialUrl: '/score' });
    expect(
      await screen.findByText('Free plan: 3 of 100 words left this month. This text: 0.'),
    ).toBeTruthy();
    const input = screen.getByLabelText(en.inputLabel);
    const disabled = () =>
      screen.getByRole('button', { name: en.submit }).props.accessibilityState.disabled;
    await fireEvent.changeText(input, 'Taxes will fall.');
    expect(disabled()).toBe(false);
    await fireEvent.changeText(input, 'Taxes will be cut.');
    expect(disabled()).toBe(true);
    expect(screen.getByText(/new words on January 1\./)).toBeTruthy();
  });

  it('says the words are used up before anything is typed, in Turkish', async () => {
    await act(() => setLocale('tr'));
    fakeAuth.signIn('ayse@example.org');
    mockAccounts(100);
    await renderRouter(routes, { initialUrl: '/score' });
    expect(await screen.findByText(tr.noWordsLeft.replace('{{day}}', '1 Ocak'))).toBeTruthy();
    expect(screen.getByRole('alert')).toBeTruthy();
    const button = screen.getByRole('button', { name: tr.submit });
    expect(button.props.accessibilityState.disabled).toBe(true);
  });

  it('explains a limit reached on another device, sending the session', async () => {
    fakeAuth.signIn('ayse@example.org');
    const fetchMock = mockAccounts(0, 403);
    await scoreText('Taxes will be cut.', en);
    expect(await screen.findByText(en.limitReached)).toBeTruthy();
    const [, init] = fetchMock.mock.calls.find(([url]) => url.endsWith('/score'))!;
    expect(new Headers(init?.headers).get('cookie')).toContain('session_token');
  });

  const scoredOnce = { language: 'en', country: 'ZZ', words: 4, scores: [axisScore('economic')] };

  it('shows a spinner while the axes are still loading after scoring', async () => {
    mockScore(200, scoredOnce, {}, () => new Promise<Response>(() => {}));
    await scoreText('Taxes will be cut.', en);

    expect(await screen.findByLabelText(en.axesLoading)).toBeTruthy();
    expect(screen.queryByTestId('score-result')).toBeNull();
  });

  it('says so when the axes fail to load after scoring', async () => {
    mockScore(200, scoredOnce, {}, async () => {
      throw new TypeError('fetch failed');
    });
    await scoreText('Taxes will be cut.', en);

    expect(await screen.findByText(en.axesError, {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.queryByLabelText(en.axesLoading)).toBeNull();
    expect(screen.queryByTestId('score-result')).toBeNull();
  });

  it('says so in Turkish when the axes fail to load after scoring', async () => {
    await act(() => setLocale('tr'));
    mockScore(200, { ...scoredOnce, language: 'tr', country: 'TR' }, {}, async () => {
      throw new TypeError('fetch failed');
    });
    await scoreText('Vergiler düşecek.', tr);

    expect(await screen.findByText(tr.axesError, {}, { timeout: 5000 })).toBeTruthy();
  });
});

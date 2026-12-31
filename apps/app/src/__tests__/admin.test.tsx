import * as Sentry from '@sentry/react-native';
import type { AdminSource, AdminStats, Feedback, Plan, PlanReader } from '@unbiased/shared';
import { CLIENT_ID_HEADER } from '@unbiased/shared';
import { fireEvent, renderRouter, screen, within } from 'expo-router/testing-library';
import { StyleSheet } from 'react-native';

import { writeAdminToken } from '@/admin/api';
import { apiBaseUrl } from '@/api/client';
import { FEEDBACK_MAX, FEEDBACK_PAGE_SIZE, feedbackFooter } from '@/admin/Feedback';
import { endOfDay } from '@/admin/Plans';
import { randomId, withClientId } from '@/api/clientId';
import AdminScreen from '@/app/admin';
import RootLayout from '@/app/_layout';
import { resources } from '@/i18n';
import { monitoringEnabled } from '@/monitoring';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'en', languageTag: 'en-US', regionCode: 'US' }],
}));
jest.mock('@sentry/react-native', () => ({
  ...jest.requireActual('@sentry/react-native'),
  captureException: jest.fn(() => 'evt-0123abcd'),
}));
// Whether a DSN started Sentry; monitoring.test.ts covers how initMonitoring sets it.
jest.mock('@/monitoring', () => ({
  ...jest.requireActual('@/monitoring'),
  monitoringEnabled: jest.fn(() => false),
}));

const routes = { _layout: RootLayout, admin: AdminScreen };
const en = resources.en.admin;
const TOKEN = 'owner-token-0123456789abcdef';

function stats(enabled = true, budget: number | null = 1): AdminStats {
  return {
    period: 'week',
    from: '2026-12-05',
    to: '2026-12-11',
    bucket: 'day',
    llm: {
      enabled,
      state: enabled ? 'active' : 'off',
      dailyBudgetUsd: budget,
      budgetSource: 'env',
      envBudgetUsd: 1,
      geminiBudgetShare: 0.5,
      tiers: {
        alertShare: 0.8,
        customSourcesShare: 0.9,
        snippetsShare: 0.95,
        alert: false,
        paused: [],
      },
      todaySpentUsd: 0.42,
      lastCallAt: '2026-12-11T09:55:00.000Z',
      providers: { anthropic: true, gemini: false },
    },
    totals: {
      costUsd: 3.5,
      calls: 1200,
      inputTokens: 900000,
      outputTokens: 120000,
      articlesFetched: 640,
      articlesScored: 512,
      articlesLlmScored: 500,
      activeUsers: 37,
    },
    models: [
      {
        model: 'claude-haiku-5-5',
        calls: 1200,
        inputTokens: 900000,
        outputTokens: 120000,
        costUsd: 3.5,
      },
    ],
    purposes: [
      { purpose: 'snippet', calls: 200, inputTokens: 90000, outputTokens: 10000, costUsd: 0.75 },
      { purpose: 'story', calls: 900, inputTokens: 700000, outputTokens: 100000, costUsd: 2.25 },
    ],
    modelCosts: [
      {
        model: 'claude-haiku-5-5',
        costUsd: { day: 0.12, week: 3.25, month: 9.75, year: 40, all: 61.2 },
      },
    ],
    series: ['2026-12-10', '2026-12-11'].map((start, i) => ({
      start,
      costUsd: i + 1,
      inputTokens: 10,
      outputTokens: 2,
      articlesScored: 5,
      activeUsers: 3,
      fetchesOk: [0, 45][i]!,
      fetchesFailed: [0, 5][i]!,
      fetchesSkipped: [0, 2][i]!,
    })),
    failingSources: [
      {
        id: '6f1c2a0e-1b7d-4c3a-9a51-2f0c8d6e7b11',
        name: 'Örnek Haber',
        country: 'TR',
        failed: 5,
        fetches: 20,
        lastStatus: 'timeout',
        lastError: 'read timed out',
      },
    ],
  };
}

const haber: AdminSource = {
  id: '6f1c2a0e-1b7d-4c3a-9a51-2f0c8d6e7b11',
  name: 'Örnek Haber',
  url: 'https://haber.example.com.tr/',
  country: 'TR',
  language: 'tr',
  hasFeed: true,
  active: true,
  orphaned: false,
  isCurated: true,
  inFreePlan: true,
  articlesLast7Days: 14,
  lastFetchedAt: null,
};

const respond = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as Response;

const feedbackItems: Feedback[] = [
  {
    id: '0b6c1f8e-7a2d-4f3b-9c11-5e2a7d4c8f01',
    userId: 'u1',
    text: 'Karanlık mod çok iyi olurdu',
    appVersion: '1.4.0',
    platform: 'android',
    language: 'tr',
    createdAt: '2026-12-27T18:30:00.000Z',
  },
  {
    id: '2d9e4a7b-3c1f-4e8a-b6d2-9f0c1a2b3c4d',
    userId: null,
    text: 'The feed loads slowly on my phone',
    appVersion: '1.3.2',
    platform: 'web',
    language: 'en',
    createdAt: '2026-12-26T08:00:00.000Z',
  },
];

/** `count` messages, newest first, alternating Turkish and English text. */
function manyFeedback(count: number): Feedback[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    userId: null,
    text: i % 2 ? `Message ${i}` : `Mesaj ${i}`,
    appVersion: '1.4.0',
    platform: 'web' as const,
    language: i % 2 ? 'en' : 'tr',
    createdAt: new Date(Date.UTC(2026, 11, 27) - i * 60_000).toISOString(),
  }));
}

function mockAdminApi({
  status = 200,
  orphaned = false,
  lastError = 'read timed out',
  feedback = feedbackItems,
} = {}) {
  const withError = (s: AdminStats): AdminStats => ({
    ...s,
    failingSources: s.failingSources.map((f) => ({ ...f, lastError })),
  });
  let current = withError(stats());
  let source = { ...haber, orphaned };
  let plans: Plan[] = [
    { id: 'free', snippetWordsPerMonth: 100, customSources: 0, allSources: false },
    { id: 'gold', snippetWordsPerMonth: 1000, customSources: 0, allSources: true },
    { id: 'diamond', snippetWordsPerMonth: 5000, customSources: 5, allSources: true },
  ];
  const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
    if (status !== 200) return respond({ error: 'unauthorized' }, status);
    if (url.startsWith(`${apiBaseUrl}/admin/llm-control`)) {
      const body = JSON.parse(String(init?.body)) as { enabled?: boolean };
      current = withError(stats(body.enabled ?? current.llm.enabled));
      return respond(current);
    }
    if (url.startsWith(`${apiBaseUrl}/admin/stats`)) return respond(current);
    if (url.startsWith(`${apiBaseUrl}/admin/sources/active`)) {
      source = {
        ...source,
        active: (JSON.parse(String(init?.body)) as { active: boolean }).active,
      };
      return respond({ updated: 1 });
    }
    if (url.endsWith('/admin/plans')) {
      if (init?.body) {
        const update = JSON.parse(String(init.body)) as Plan;
        plans = plans.map((p) => (p.id === update.id ? { ...p, ...update } : p));
      }
      return respond({ plans });
    }
    if (url.endsWith('/admin/plan-readers')) {
      if (!init?.body) return respond({ readers: [] });
      const grant = JSON.parse(String(init.body)) as PlanReader;
      if (grant.email !== 'ayse@example.org') return respond({ error: 'not_found' }, 404);
      return respond({ readers: [{ ...grant, grantedBy: 'admin' }] });
    }
    if (url.startsWith(`${apiBaseUrl}/admin/sources`)) return respond({ sources: [source] });
    if (url.startsWith(`${apiBaseUrl}/admin/feedback?`)) {
      const limit = Number(new URL(url).searchParams.get('limit'));
      return respond({ feedback: feedback.slice(0, limit) });
    }
    return respond({}, 404);
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

afterEach(() => writeAdminToken(null));

describe('Admin dashboard', () => {
  it('asks for the token and sends it as a bearer token', async () => {
    const fetchMock = mockAdminApi();
    await renderRouter(routes, { initialUrl: '/admin' });
    await fireEvent.changeText(screen.getByLabelText(en.tokenLabel), TOKEN);
    await fireEvent.press(screen.getByText(en.signIn));

    expect(await screen.findByText('37')).toBeTruthy();
    const [, init] = fetchMock.mock.calls.find(([u]) => u.includes('/admin/stats'))!;
    expect(fetchMock.mock.calls.map(([u]) => u)).toContain(`${apiBaseUrl}/admin/stats?period=week`);
    expect((init?.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
    expect(screen.getByText('$3.5000')).toBeTruthy();
    expect(screen.getByText(/Claude key: set · Gemini key: missing/)).toBeTruthy();
    expect(screen.getByText(en.totals.activeUsersNote)).toBeTruthy();
  });

  it('lists feedback newest first with date, version, platform and language', async () => {
    writeAdminToken(TOKEN);
    const fetchMock = mockAdminApi();
    await renderRouter(routes, { initialUrl: '/admin' });

    expect(await screen.findByText(en.feedback.title)).toBeTruthy();
    const first = await screen.findByTestId(`feedback-${feedbackItems[0]!.id}`);
    const row = (f: Feedback, who: string) =>
      en.feedback.row
        .replace('{{date}}', new Date(f.createdAt).toLocaleString())
        .replace('{{version}}', f.appVersion)
        .replace('{{platform}}', f.platform)
        .replace('{{language}}', f.language)
        .replace('{{who}}', who);
    expect(within(first).getByText(row(feedbackItems[0]!, en.feedback.account))).toBeTruthy();
    expect(within(first).getByText('Karanlık mod çok iyi olurdu')).toBeTruthy();
    const second = screen.getByTestId(`feedback-${feedbackItems[1]!.id}`);
    expect(within(second).getByText(row(feedbackItems[1]!, en.feedback.anonymous))).toBeTruthy();

    const [, init] = fetchMock.mock.calls.find(
      ([u]) => u === `${apiBaseUrl}/admin/feedback?limit=${FEEDBACK_PAGE_SIZE}`,
    )!;
    expect((init?.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('says when there is no feedback yet', async () => {
    writeAdminToken(TOKEN);
    mockAdminApi({ feedback: [] });
    await renderRouter(routes, { initialUrl: '/admin' });

    expect(await screen.findByText(en.feedback.empty)).toBeTruthy();
  });

  it('loads more feedback until the list ends', async () => {
    writeAdminToken(TOKEN);
    const many = manyFeedback(FEEDBACK_PAGE_SIZE * 2 + 3);
    const fetchMock = mockAdminApi({ feedback: many });
    await renderRouter(routes, { initialUrl: '/admin' });

    expect(await screen.findByTestId(`feedback-${many[FEEDBACK_PAGE_SIZE - 1]!.id}`)).toBeTruthy();
    expect(screen.queryByTestId(`feedback-${many[FEEDBACK_PAGE_SIZE]!.id}`)).toBeNull();
    expect(screen.queryByText(en.feedback.end)).toBeNull();

    await fireEvent.press(screen.getByText(en.feedback.more));
    expect(
      await screen.findByTestId(`feedback-${many[FEEDBACK_PAGE_SIZE * 2 - 1]!.id}`),
    ).toBeTruthy();
    expect(fetchMock.mock.calls.map(([u]) => u)).toContain(
      `${apiBaseUrl}/admin/feedback?limit=${FEEDBACK_PAGE_SIZE * 2}`,
    );

    await fireEvent.press(screen.getByText(en.feedback.more));
    expect(await screen.findByTestId(`feedback-${many.at(-1)!.id}`)).toBeTruthy();
    expect(screen.getByText(en.feedback.end)).toBeTruthy();
    expect(screen.queryByText(en.feedback.more)).toBeNull();
  });

  it('offers more feedback until a short page or the API limit', () => {
    expect(feedbackFooter(FEEDBACK_PAGE_SIZE, FEEDBACK_PAGE_SIZE)).toBe('more');
    expect(feedbackFooter(FEEDBACK_PAGE_SIZE - 1, FEEDBACK_PAGE_SIZE)).toBe('end');
    expect(feedbackFooter(0, FEEDBACK_PAGE_SIZE)).toBe('end');
    expect(feedbackFooter(FEEDBACK_MAX, FEEDBACK_MAX)).toBe('max');
    expect(feedbackFooter(FEEDBACK_MAX - 1, FEEDBACK_MAX)).toBe('end');
  });

  it('switches LLM scoring off and changes the period', async () => {
    writeAdminToken(TOKEN);
    const fetchMock = mockAdminApi();
    await renderRouter(routes, { initialUrl: '/admin' });
    await screen.findByText('37');

    await fireEvent(screen.getByRole('switch', { name: en.llm.switch }), 'valueChange', false);
    const post = fetchMock.mock.calls.find(([u]) => u.endsWith('/admin/llm-control'));
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ enabled: false });
    expect(await screen.findByText(`${en.llm.scoring}: ${en.llm.state.off}`)).toBeTruthy();

    await fireEvent.press(screen.getByRole('radio', { name: en.period.year }));
    await screen.findByText('37');
    expect(fetchMock.mock.calls.some(([u]) => u.endsWith('/admin/stats?period=year'))).toBe(true);
  });

  it("shows each model's cost for every period, with the selected one in bold", async () => {
    writeAdminToken(TOKEN);
    mockAdminApi();
    await renderRouter(routes, { initialUrl: '/admin' });
    await screen.findByText('37');

    expect(screen.getByText(en.modelCosts.title)).toBeTruthy();
    const row = screen.getByLabelText(/^claude-haiku-5-5: Today/);
    expect(row.props.accessibilityLabel).toBe(
      'claude-haiku-5-5: Today $0.1200, 7 days $3.2500, 30 days $9.7500, 12 months $40.00, All time $61.20',
    );
    const weight = (text: string) => screen.getByText(text).props.style.fontWeight;
    expect(weight('$3.2500')).toBe('700');
    expect(weight('$61.20')).toBe('400');
  });

  it('splits the cost between snippet and story scoring, and names what was not tracked', async () => {
    writeAdminToken(TOKEN);
    mockAdminApi();
    await renderRouter(routes, { initialUrl: '/admin' });
    await screen.findByText('37');

    expect(screen.getByText(en.purposes.title)).toBeTruthy();
    expect(
      screen.getByText(/^Snippets: \$0\.7500 \(25%\) · 100,000 tokens .* 200 calls$/),
    ).toBeTruthy();
    expect(
      screen.getByText(/^Stories: \$2\.2500 \(75%\) · 800,000 tokens .* 900 calls$/),
    ).toBeTruthy();
    // $3.50 in total, $3.00 of it with a purpose.
    expect(screen.getByText(/^\$0\.5000 more was spent before/)).toBeTruthy();
  });

  it('shows the fetch success rate per day and the sources that fail most', async () => {
    writeAdminToken(TOKEN);
    mockAdminApi();
    await renderRouter(routes, { initialUrl: '/admin' });
    await screen.findByText('37');

    const title = en.fetch.title.replace('{{bucket}}', 'day');
    expect(screen.getByText(title)).toBeTruthy();
    // 45 ok of 50 that were not skipped, over the whole window.
    const summary = 'Success rate 90% · 45 ok, 5 failed, 2 skipped (robots.txt)';
    expect(screen.getAllByText(summary).length).toBeGreaterThan(0);
    expect(screen.getByLabelText(`2026-12-11: ${summary}`)).toBeTruthy();
    const empty = 'Success rate no fetches · 0 ok, 0 failed, 0 skipped (robots.txt)';
    expect(screen.getByLabelText(`2026-12-10: ${empty}`)).toBeTruthy();
    // The day with no fetches is a muted outline, not a solid bar like a real rate.
    const bar = (start: string) =>
      within(screen.getByLabelText(title)).getByTestId(`bar-${start}`).props.style;
    expect(bar('2026-12-10').borderStyle).toBe('dashed');
    expect(bar('2026-12-11').borderStyle).toBeUndefined();
    const cost = en.chart.cost.replace('{{bucket}}', 'day');
    expect(
      within(screen.getByLabelText(cost)).getByTestId('bar-2026-12-10').props.style.borderStyle,
    ).toBeUndefined();
    expect(
      screen.getByText(/Örnek Haber \(TR\): 5 of 20 failed, last status timeout/),
    ).toBeTruthy();
    expect(screen.getByText(/read timed out/)).toBeTruthy();
  });

  it('cuts a long last error to a few lines in the failing-sources row', async () => {
    writeAdminToken(TOKEN);
    const longError = `Traceback (most recent call last):\n${'  File "fetch.py", line 42, in get\n'.repeat(40)}httpx.ReadTimeout: bağlantı zaman aşımına uğradı`;
    mockAdminApi({ lastError: longError });
    await renderRouter(routes, { initialUrl: '/admin' });
    await screen.findByText('37');

    const row = screen.getByText(/Örnek Haber \(TR\): 5 of 20 failed/);
    expect(row.props.numberOfLines).toBe(3);
    expect(row.props.ellipsizeMode).toBe('tail');
    // The error itself is still there, only clamped on screen.
    expect(screen.getByText(/httpx\.ReadTimeout/)).toBeTruthy();
  });

  it('saves a new daily budget', async () => {
    writeAdminToken(TOKEN);
    const fetchMock = mockAdminApi();
    await renderRouter(routes, { initialUrl: '/admin' });
    await screen.findByText('37');

    await fireEvent.changeText(screen.getByLabelText(en.llm.budgetLabel), '2,5');
    await fireEvent.press(screen.getByText(en.llm.save));
    const post = fetchMock.mock.calls.find(([u]) => u.endsWith('/admin/llm-control'));
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ dailyBudgetUsd: 2.5 });
  });

  it('switches a news source off', async () => {
    writeAdminToken(TOKEN);
    const fetchMock = mockAdminApi();
    await renderRouter(routes, { initialUrl: '/admin' });
    const name = en.sources.switch.replace('{{name}}', haber.name);
    await screen.findByText(haber.name);

    await fireEvent(screen.getByRole('switch', { name }), 'valueChange', false);
    const post = fetchMock.mock.calls.find(([u]) => u.endsWith('/admin/sources/active'));
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ ids: [haber.id], active: false });
    expect(await screen.findByText(/0 of 1 are on/)).toBeTruthy();
    expect(screen.getByRole('switch', { name }).props.value).toBe(false);
  });

  const sent = (fetchMock: ReturnType<typeof mockAdminApi>, path: string) =>
    fetchMock.mock.calls
      .filter(([u, init]) => u.endsWith(path) && init?.body)
      .map(([, init]) => JSON.parse(String(init?.body)) as unknown);

  it('saves the limits of one plan', async () => {
    writeAdminToken(TOKEN);
    const fetchMock = mockAdminApi();
    await renderRouter(routes, { initialUrl: '/admin' });
    const words = await screen.findByLabelText(`Free: ${en.plans.words}`);
    const save = () => screen.getByRole('button', { name: 'Save Free' });
    expect(save().props.accessibilityState.disabled).toBe(true);

    await fireEvent.changeText(words, 'many');
    expect(save().props.accessibilityState.disabled).toBe(true);
    await fireEvent.changeText(words, '250');
    await fireEvent.press(save());
    expect(sent(fetchMock, '/admin/plans')).toEqual([
      { id: 'free', snippetWordsPerMonth: 250, customSources: 0, allSources: false },
    ]);
  });

  // Jest does no layout, so this checks the rule that keeps 320 px screens from scrolling
  // sideways: a row holding buttons wraps. In Turkish, "Ücretsiz planını kaydet" next to its
  // switch is wider than a 320 px card (#930).
  it('lets the rows with buttons wrap on narrow screens', async () => {
    writeAdminToken(TOKEN);
    mockAdminApi();
    await renderRouter(routes, { initialUrl: '/admin' });
    await screen.findByText(haber.name);
    const row = (name: string) => {
      let node = screen.getByRole('button', { name }).parent;
      while (node && StyleSheet.flatten(node.props.style)?.flexDirection !== 'row') {
        node = node.parent;
      }
      return StyleSheet.flatten(node?.props.style);
    };
    for (const name of ['Save Free', 'Turn on 1', 'Turn off 1']) {
      expect(row(name)).toMatchObject({ flexDirection: 'row', flexWrap: 'wrap' });
    }
  });

  it('gives a reader a plan until a day, and says when nobody has the email', async () => {
    writeAdminToken(TOKEN);
    const fetchMock = mockAdminApi();
    await renderRouter(routes, { initialUrl: '/admin' });
    await screen.findByText(en.planReaders.none);

    const email = screen.getByLabelText(en.planReaders.email);
    await fireEvent.changeText(email, 'nobody@example.org');
    await fireEvent.press(screen.getByText(en.planReaders.give));
    expect(await screen.findByText(en.planReaders.noAccount)).toBeTruthy();

    await fireEvent.changeText(email, 'ayse@example.org');
    await fireEvent.changeText(screen.getByLabelText(en.planReaders.ends), '2027-06-30');
    await fireEvent.press(screen.getByRole('radio', { name: 'Diamond' }));
    await fireEvent.press(screen.getByText(en.planReaders.give));
    expect(
      await screen.findByText('ayse@example.org · Diamond · given by hand · until 2027-06-30'),
    ).toBeTruthy();
    expect(sent(fetchMock, '/admin/plan-readers')[1]).toEqual({
      email: 'ayse@example.org',
      plan: 'diamond',
      endsAt: '2027-06-30T23:59:59.000Z',
    });
  });

  it('reads the end day strictly', () => {
    expect(endOfDay(' ')).toBeNull();
    for (const bad of ['2027-02-30', '30.06.2027', '2027-6-3']) {
      expect(endOfDay(bad)).toBeUndefined();
    }
  });

  it('takes an outlet off the free list', async () => {
    writeAdminToken(TOKEN);
    const fetchMock = mockAdminApi();
    await renderRouter(routes, { initialUrl: '/admin' });
    const name = en.sources.freeSwitch.replace('{{name}}', haber.name);
    await fireEvent.press(await screen.findByRole('checkbox', { name }));
    expect(sent(fetchMock, '/admin/sources/free-plan')).toEqual([
      { ids: [haber.id], inFreePlan: false },
    ]);
  });

  it('says when a source is not fetched because no reader has it', async () => {
    writeAdminToken(TOKEN);
    mockAdminApi({ orphaned: true });
    await renderRouter(routes, { initialUrl: '/admin' });
    expect(await screen.findByText(new RegExp(en.sources.orphaned))).toBeTruthy();
  });

  it('hides the Sentry test button when error tracking is off', async () => {
    writeAdminToken(TOKEN);
    mockAdminApi();
    await renderRouter(routes, { initialUrl: '/admin' });
    await screen.findByText('37');
    expect(screen.queryByText(en.sentryTest.send)).toBeNull();
  });

  it('sends one test error to Sentry and shows its event id', async () => {
    jest.mocked(monitoringEnabled).mockReturnValue(true);
    writeAdminToken(TOKEN);
    mockAdminApi();
    await renderRouter(routes, { initialUrl: '/admin' });
    await fireEvent.press(await screen.findByRole('button', { name: en.sentryTest.send }));

    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    const [error] = jest.mocked(Sentry.captureException).mock.calls[0]!;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('sentry test error');
    expect(
      await screen.findByText(en.sentryTest.sent.replace('{{id}}', 'evt-0123abcd')),
    ).toBeTruthy();
    jest.mocked(monitoringEnabled).mockReturnValue(false);
  });

  it('forgets a wrong token and asks again', async () => {
    writeAdminToken('wrong-token');
    mockAdminApi({ status: 401 });
    await renderRouter(routes, { initialUrl: '/admin' });
    expect(await screen.findByText(en.wrongToken)).toBeTruthy();
    expect(screen.getByLabelText(en.tokenLabel)).toBeTruthy();
  });
});

describe('Install id', () => {
  it('is a random v4 uuid', () => {
    const a = randomId();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(randomId()).not.toBe(a);
  });

  it('goes only on feed requests, with the same id each time', async () => {
    const inner = jest.fn(async () => respond({}));
    const wrapped = withClientId(() => inner as unknown as typeof fetch);
    await wrapped(`${apiBaseUrl}/feed?limit=20`, { headers: { accept: 'application/json' } });
    await wrapped(`${apiBaseUrl}/feed?limit=20&cursor=x`);
    await wrapped(`${apiBaseUrl}/axes`);
    const headers = (inner.mock.calls as unknown as [string, RequestInit?][]).map(([, init]) =>
      new Headers(init?.headers).get(CLIENT_ID_HEADER),
    );
    expect(headers[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(headers[1]).toBe(headers[0]);
    expect(headers[2]).toBeNull();
  });
});

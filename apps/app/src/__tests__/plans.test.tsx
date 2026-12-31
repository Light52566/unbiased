import type { Plan, PlanUsage } from '@unbiased/shared';
import { router } from 'expo-router';
import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';

import RootLayout from '@/app/_layout';
import PlansScreen from '@/app/plans';
import ScoreScreen from '@/app/(tabs)/score';
import SettingsScreen from '@/app/(tabs)/settings';
import SourcesScreen from '@/app/sources';
import StoryScreen from '@/app/story/[id]';
import { resources, setLocale } from '@/i18n';
import { fakeAuth } from '@/test-utils/fakeAuth';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'en', languageTag: 'en-US', regionCode: 'US' }],
}));

const routes = {
  _layout: RootLayout,
  plans: PlansScreen,
  score: ScoreScreen,
  settings: SettingsScreen,
  sources: SourcesScreen,
  'story/[id]': StoryScreen,
};
const { en, tr } = resources;

const respond = (body: unknown, status = 200) =>
  ({
    ok: status < 400,
    status,
    headers: new Headers(),
    json: async () => body,
    text: async () => JSON.stringify(body),
  }) as Response;

const PLANS: Plan[] = [
  { id: 'free', snippetWordsPerMonth: 2000, customSources: 0, allSources: false },
  { id: 'gold', snippetWordsPerMonth: 20000, customSources: 5, allSources: true },
  { id: 'diamond', snippetWordsPerMonth: 100000, customSources: 25, allSources: true },
];

/** A Gold reader's usage; `full` = every word and own source used. */
const usage = (full = false): PlanUsage => {
  const plan = PLANS[1]!;
  const words = plan.snippetWordsPerMonth;
  return {
    plan,
    snippetWords: { used: full ? words : 0, limit: words, resetsAt: '2027-01-01T00:00:00Z' },
    customSources: { used: full ? plan.customSources : 0, limit: plan.customSources },
    storeSubscription: false,
  };
};

/** A server with sign-in on; GET /plans answers what `plans()` gives at the time. */
function mockApi({
  plans = () => respond({ plans: PLANS }),
  full = false,
}: { plans?: () => Response; full?: boolean } = {}) {
  const fetchMock = jest.fn(async (url: string) => {
    const path = new URL(url, 'http://test.invalid').pathname;
    if (path.endsWith('/auth/providers')) {
      return respond({ emailLink: true, apple: false, google: false });
    }
    if (path.endsWith('/plans')) return plans();
    if (path.endsWith('/me/usage')) return respond(usage(full));
    if (path.endsWith('/me/settings')) return respond({ sources: null, axes: null });
    if (path.includes('/articles/')) return respond({ error: 'plan_required' }, 403);
    return respond({ sources: [], axes: [] });
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

afterEach(async () => {
  await act(() => setLocale('en'));
});

describe('plans screen', () => {
  it('shows each plan with its limits and marks the reader’s plan', async () => {
    fakeAuth.signIn('ayse@example.org');
    mockApi();
    await renderRouter(routes, { initialUrl: '/plans' });

    expect(await screen.findByRole('header', { name: 'Gold, your current plan' })).toBeTruthy();
    expect(screen.getByRole('header', { name: en.plans.title })).toBeTruthy();
    expect(screen.getByRole('header', { name: 'Free' })).toBeTruthy();
    expect(screen.getByRole('header', { name: 'Diamond' })).toBeTruthy();
    // A visible badge too; screen readers get it from the header, so it is hidden from them.
    expect(screen.getAllByText(en.plans.current, { includeHiddenElements: true })).toHaveLength(1);
    expect(screen.queryByText(en.plans.current)).toBeNull();
    expect(screen.getByText(en.plans.notForSale)).toBeTruthy();
    expect(screen.getByText(en.plans.outletsFree)).toBeTruthy();
    expect(screen.getAllByText(en.plans.outletsAll)).toHaveLength(2);
    expect(screen.getByText('2,000 words a month to score your own snippets')).toBeTruthy();
    expect(screen.getByText('100,000 words a month to score your own snippets')).toBeTruthy();
    expect(screen.getByText(en.plans.ownNone)).toBeTruthy();
    expect(screen.getByText('Add up to 25 of your own sources')).toBeTruthy();
    expect(screen.queryByText(en.plans.signedOut)).toBeNull();
  });

  it('works signed out, in Turkish, and offers sign-in', async () => {
    await act(() => setLocale('tr'));
    mockApi();
    await renderRouter(routes, { initialUrl: '/plans' });

    expect(await screen.findByRole('header', { name: 'Altın' })).toBeTruthy();
    expect(screen.getByRole('header', { name: tr.plans.title })).toBeTruthy();
    expect(screen.getByText(tr.plans.notForSale)).toBeTruthy();
    expect(screen.getByText(tr.plans.signedOut)).toBeTruthy();
    expect(screen.getByRole('link', { name: tr.auth.signIn })).toBeTruthy();
    expect(screen.queryByText(tr.plans.current, { includeHiddenElements: true })).toBeNull();
    expect(screen.getByText('Kendi metinlerinizi puanlamak için ayda 20.000 kelime')).toBeTruthy();
    expect(screen.getByText('En fazla 5 kendi kaynağınızı ekleyebilirsiniz')).toBeTruthy();
  });

  it('says when the plans could not be loaded, and tries again', async () => {
    let fail = true;
    mockApi({
      plans: () => (fail ? respond({ error: 'unavailable' }, 503) : respond({ plans: PLANS })),
    });
    await renderRouter(routes, { initialUrl: '/plans' });

    // The app's query client retries once before showing the error.
    expect(await screen.findByRole('alert', {}, { timeout: 5000 })).toHaveTextContent(
      en.plans.error,
    );
    fail = false;
    await fireEvent.press(screen.getByRole('button', { name: en.plans.retry }));
    expect(await screen.findByRole('header', { name: 'Diamond' })).toBeTruthy();
  });

  it('opens from Settings, returns there, and shows a limit an admin changed', async () => {
    fakeAuth.signIn('ayse@example.org');
    let plans = PLANS;
    mockApi({ plans: () => respond({ plans }) });
    const view = await renderRouter(routes, { initialUrl: '/settings' });

    await fireEvent.press(await screen.findByRole('link', { name: en.plans.link }));
    expect(view).toHavePathname('/plans');
    expect(await screen.findByText('Add up to 5 of your own sources')).toBeTruthy();

    await act(() => router.back());
    expect(view).toHavePathname('/settings');

    plans = PLANS.map((p) => (p.id === 'gold' ? { ...p, customSources: 9 } : p));
    await fireEvent.press(screen.getByRole('link', { name: en.plans.link }));
    expect(await screen.findByText('Add up to 9 of your own sources')).toBeTruthy();
  });

  it.each([
    ['a locked story', '/story/11111111-1111-4111-8111-111111111111', false],
    ['Score, with no words left', '/score', true],
    ['Sources, with every own source used', '/sources', true],
  ])('opens from %s and returns there', async (_, from, full) => {
    if (full) fakeAuth.signIn('ayse@example.org');
    mockApi({ full });
    const view = await renderRouter(routes, { initialUrl: from });

    await fireEvent.press(await screen.findByRole('link', { name: en.plans.link }));
    expect(view).toHavePathname('/plans');
    await act(() => router.back());
    expect(view).toHavePathname(from);
  });

  it('is not offered on Score while words are left', async () => {
    fakeAuth.signIn('ayse@example.org');
    mockApi();
    await renderRouter(routes, { initialUrl: '/score' });

    expect(await screen.findByText(/20,000 of 20,000 words left/)).toBeTruthy();
    expect(screen.queryByRole('link', { name: en.plans.link })).toBeNull();
  });
});

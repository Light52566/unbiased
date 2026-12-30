// Fixes for the web axe check (#959): what axe reads is the DOM react-native-web renders.
import { BiasMeter } from '@unbiased/ui';
import { ExpoRoot } from 'expo-router';
import { getMockContext } from 'expo-router/testing-library';
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import NotFoundScreen from '@/app/+not-found';
import TabsLayout from '@/app/(tabs)/_layout';
import FeedScreen from '@/app/(tabs)/index';
import RootLayout from '@/app/_layout';
import { SaveButton } from '@/components/SaveButton';
import { i18n, resources } from '@/i18n';
import { createList } from '@/lists/model';
import { loadLists, updateLists } from '@/lists/useLists';
import { mockFeedPages } from '@/test-utils/mockFeed';
import { themes } from '@/theme/tokens';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'tr', languageTag: 'tr-TR', regionCode: 'TR' }],
}));

// setup.ts keeps the intro flag in memory, seen unless a test says otherwise.
const { setSeenForTests } = jest.requireMock<{ setSeenForTests(seen: boolean): void }>(
  '@/intro/storage',
);

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const tr = resources.tr;
const routes = {
  _layout: RootLayout,
  '(tabs)/_layout': TabsLayout,
  '(tabs)/index': FeedScreen,
  '+not-found': NotFoundScreen,
};

const roots: Root[] = [];

async function renderDom(element: ReactElement): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(element));
  await act(async () => {});
  return container;
}

/** Let timers and promises run until `done()` holds (about 2s at most). */
async function waitFor(done: () => boolean) {
  for (let i = 0; i < 200 && !done(); i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  expect(done()).toBe(true);
}

const openApp = (location: string) =>
  renderDom(<ExpoRoot context={getMockContext(routes)} location={location} />);

const dialogs = () => [...document.querySelectorAll<HTMLElement>('[role="dialog"]')];

/** What is visible and not behind an inert screen. */
const live = (el: Element) => !el.closest('[inert]');

const importMode = process.env.EXPO_ROUTER_IMPORT_MODE;
beforeEach(() => {
  mockFeedPages({ items: [], nextCursor: null });
  process.env.EXPO_ROUTER_IMPORT_MODE = 'sync';
});
afterEach(async () => {
  await act(async () => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  setSeenForTests(true);
  if (importMode === undefined) delete process.env.EXPO_ROUTER_IMPORT_MODE;
  else process.env.EXPO_ROUTER_IMPORT_MODE = importMode;
});

// axe aria-prohibited-attr: a label on an element with no role may be ignored.
it('gives the bias meter a role that allows its label', async () => {
  const { colors } = themes.light;
  const container = await renderDom(
    <BiasMeter
      axis={{
        name: { en: 'Economic', tr: 'Ekonomik' },
        negativePole: { en: 'Left', tr: 'Sol' },
        positivePole: { en: 'Right', tr: 'Sağ' },
      }}
      value={0.4}
      calibrated
      locale="tr"
      colors={{
        track: colors.surface,
        band: colors.border,
        marker: colors.primary,
        text: colors.text,
        textMuted: colors.textMuted,
        border: colors.border,
      }}
    />,
  );
  const meter = container.querySelector('[data-testid="bias-meter"]');
  expect(meter?.getAttribute('role')).toBe('img');
  expect(meter?.getAttribute('aria-label')).toContain('Ekonomik');
});

// axe aria-dialog-name: one named dialog, not a nameless one around ours.
describe('dialogs have one name', () => {
  /**
   * Ends the Modal's opening animation, which jsdom never plays. Only then does React
   * Native Web make its wrapper `role="dialog"` (and listen for Escape), as a browser does
   * 250 ms after opening.
   */
  async function finishOpening() {
    // The wrapper is the first aria-modal element; the animated box is two levels up.
    const wrapper = document.querySelector('[aria-modal="true"]');
    const animated = wrapper?.parentElement?.parentElement;
    expect(animated).toBeTruthy();
    await act(async () => animated?.dispatchEvent(new Event('animationend', { bubbles: true })));
  }

  /** The one dialog there is, with its name. */
  function onlyDialog(): { dialog: HTMLElement | undefined; name: string | null | undefined } {
    expect(dialogs()).toHaveLength(1);
    const [dialog] = dialogs();
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    return { dialog, name: dialog?.getAttribute('aria-label') };
  }

  it('the first-run intro, while it fades in and once it is open', async () => {
    setSeenForTests(false);
    await openApp('/');
    await waitFor(() => dialogs().length > 0);
    const opening = onlyDialog();
    expect(opening.name).toBe(tr.intro.dialogLabel);
    // Focus still moves into it.
    expect(opening.dialog?.contains(document.activeElement)).toBe(true);

    await finishOpening();
    const open = onlyDialog();
    expect(open.name).toBe(tr.intro.dialogLabel);
    expect(open.dialog?.contains(document.activeElement)).toBe(true);
  });

  it('the filter panel, which Escape closes and which hands focus back', async () => {
    await openApp('/');
    const opener = () =>
      [...document.querySelectorAll<HTMLElement>('[role="button"]')].find(
        (el) => live(el) && el.textContent === tr.filters.open,
      );
    // Once the feed has loaded, so the Filters button is not replaced under the test.
    await waitFor(() => document.body.textContent?.includes(tr.feed.empty) ?? false);
    await waitFor(() => opener() !== undefined);
    await act(async () => opener()?.focus());
    await act(async () => opener()?.click());
    await waitFor(() => document.querySelector('[data-testid="filter-sheet"]') !== null);
    await finishOpening();
    const { dialog, name } = onlyDialog();
    expect(name).toBe(tr.filters.title);
    expect(dialog?.contains(document.activeElement)).toBe(true);

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true }));
    });
    // Closing fades out too; its end takes the panel away.
    await finishOpening();
    await waitFor(() => document.querySelector('[data-testid="filter-sheet"]') === null);
    expect(dialogs()).toHaveLength(0);
    expect(document.activeElement).toBe(opener());
  });

  it('the list picker, while it fades in and once it is open', async () => {
    await act(async () => {
      await loadLists();
      updateLists((s) => createList(s, 'Seçimler', 'local-1'));
    });
    const container = await renderDom(
      <SaveButton
        article={{
          id: '11111111-1111-4111-8111-111111111111',
          url: 'https://example.com.tr/haber',
          title: 'Seçim sonuçları açıklandı',
          language: 'tr',
          country: 'TR',
          publishedAt: '2026-12-01T09:00:00+03:00',
          sourceName: 'Örnek Gazete',
        }}
      />,
    );
    await act(async () =>
      container.querySelector<HTMLElement>('[aria-haspopup="dialog"]')?.click(),
    );
    expect(onlyDialog().name).toBe(i18n.t('lists.pickerTitle'));
    await finishOpening();
    expect(onlyDialog().name).toBe(i18n.t('lists.pickerTitle'));
  });
});

// axe landmark-one-main and region.
describe('each screen is in one main landmark', () => {
  it('a tab, with its bar outside', async () => {
    await openApp('/');
    await waitFor(() => document.querySelector('main') !== null);
    const mains = [...document.querySelectorAll('main')].filter(live);
    expect(mains).toHaveLength(1);
    expect(mains[0]?.querySelector('[role="tablist"]')).toBeNull();
    expect(mains[0]?.querySelector('main')).toBeNull();
  });

  it('a screen of the root stack', async () => {
    await openApp('/nope');
    await waitFor(() => document.querySelector('[data-testid="not-found"]') !== null);
    const mains = [...document.querySelectorAll('main')].filter(live);
    expect(mains).toHaveLength(1);
    expect(mains[0]?.querySelector('[data-testid="not-found"]')).not.toBeNull();
  });
});

// axe label-content-name-mismatch: voice control needs the visible words in the label.
it('labels the not-found link with the words it shows', async () => {
  await openApp('/nope');
  await waitFor(() => document.querySelector('[data-testid="go-to-feed"]') !== null);
  const link = document.querySelector('[data-testid="go-to-feed"]');
  const words = tr.nav.goTo.replace('{{screen}}', tr.tabs.feed);
  expect(link?.textContent).toBe(words);
  expect(link?.getAttribute('aria-label')).toBe(words);
});

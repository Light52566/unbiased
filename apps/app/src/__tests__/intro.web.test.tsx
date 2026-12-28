// The first-run intro in the browser, with the real localStorage-backed flag (setup.ts
// swaps in an in-memory one for every other test).
import { ExpoRoot } from 'expo-router';
import { getMockContext } from 'expo-router/testing-library';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

import TabsLayout from '@/app/(tabs)/_layout';
import FeedScreen from '@/app/(tabs)/index';
import RootLayout from '@/app/_layout';
import { resources } from '@/i18n';
import { mockFeedPages } from '@/test-utils/mockFeed';

// The real module, plus the reset hook resetDevice() calls (beforeEach clears localStorage).
jest.mock('@/intro/storage', () => ({
  ...jest.requireActual('@/intro/storage'),
  clearStoredForTests: () => {},
}));

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'en', languageTag: 'en-US' }],
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const routes = {
  _layout: RootLayout,
  '(tabs)/_layout': TabsLayout,
  '(tabs)/index': FeedScreen,
};

const KEY = 'unbiased.intro-seen.v1.txt';
const en = resources.en.intro;

/** Start the app at / in a fresh browser tab; returns a function that closes it. */
async function open() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(<ExpoRoot context={getMockContext(routes)} location="/" />));
  await act(async () => {});
  return async () => {
    await act(async () => root.unmount());
    container.remove();
  };
}

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const button = (name: string) =>
  dialog()?.querySelector<HTMLElement>(`[role="button"][aria-label="${name}"]`) ?? null;

describe('first-run intro on web', () => {
  const importMode = process.env.EXPO_ROUTER_IMPORT_MODE;
  beforeEach(() => {
    localStorage.clear();
    mockFeedPages({ items: [], nextCursor: null });
    process.env.EXPO_ROUTER_IMPORT_MODE = 'sync';
  });
  afterEach(() => {
    document.body.innerHTML = '';
    if (importMode === undefined) delete process.env.EXPO_ROUTER_IMPORT_MODE;
    else process.env.EXPO_ROUTER_IMPORT_MODE = importMode;
  });

  it('opens once per browser as a modal dialog, and not again after it is skipped', async () => {
    const close = await open();

    expect(dialog()?.getAttribute('aria-modal')).toBe('true');
    expect(dialog()?.getAttribute('aria-label')).toBe(en.dialogLabel);
    expect(dialog()?.textContent).toContain(en.pages.axes.title);
    expect(dialog()?.querySelector('[role="heading"]')?.textContent).toBe(en.pages.axes.title);

    await act(async () => button(en.skip)!.click());
    expect(dialog()).toBeNull();
    expect(localStorage.getItem(KEY)).toBe('1');
    await close();

    // A later visit in the same browser.
    const closeAgain = await open();
    expect(document.body.textContent).toContain(resources.en.feed.empty);
    expect(dialog()).toBeNull();
    await closeAgain();
  });
});

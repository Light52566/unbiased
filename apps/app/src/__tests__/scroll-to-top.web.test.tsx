import { ExpoRoot, router } from 'expo-router';
import { getMockContext } from 'expo-router/testing-library';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import TabsLayout from '@/app/(tabs)/_layout';
import FeedScreen from '@/app/(tabs)/index';
import RootLayout from '@/app/_layout';
import SettingsScreen from '@/app/settings';
import { makeArticle, mockFeedPages } from '@/test-utils/mockFeed';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'tr', languageTag: 'tr-TR' }],
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const routes = {
  _layout: RootLayout,
  '(tabs)/_layout': TabsLayout,
  '(tabs)/index': FeedScreen,
  settings: SettingsScreen,
};

describe('tapping the header on web', () => {
  const importMode = process.env.EXPO_ROUTER_IMPORT_MODE;
  const { matchMedia } = window;
  let container: HTMLElement;
  let root: Root;
  // jsdom has no scroll() on elements.
  const scroll = jest.fn(function (this: Element, options: ScrollToOptions) {
    this.scrollTop = options.top!;
  });

  const feed = () => container.querySelector<HTMLElement>('[data-testid="feed-list"]')!;
  /** The tap area of the open screen; screens behind it are inert. */
  const header = () =>
    container.querySelector<HTMLElement>('[data-testid="header-scroll-to-top"]:not([inert] *)')!;
  const click = (element: HTMLElement) => act(async () => element.click());

  beforeEach(async () => {
    process.env.EXPO_ROUTER_IMPORT_MODE = 'sync';
    scroll.mockClear();
    Element.prototype.scroll = scroll as unknown as typeof Element.prototype.scroll;
    mockFeedPages({ items: [makeArticle(1, { title: 'Uzun haber' })], nextCursor: null });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(<ExpoRoot context={getMockContext(routes)} location="/" />));
    for (let i = 0; i < 50 && !feed(); i++) {
      await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));
    }
    feed().scrollTop = 900;
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.innerHTML = '';
    window.matchMedia = matchMedia;
    delete (Element.prototype as Partial<Element>).scroll;
    if (importMode === undefined) delete process.env.EXPO_ROUTER_IMPORT_MODE;
    else process.env.EXPO_ROUTER_IMPORT_MODE = importMode;
  });

  it('scrolls the feed smoothly to the top', async () => {
    await click(header());
    expect(feed().scrollTop).toBe(0);
    expect(scroll).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' });
  });

  it('jumps straight there when the reader prefers reduced motion', async () => {
    window.matchMedia = ((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
    })) as typeof window.matchMedia;
    await click(header());
    expect(scroll).toHaveBeenCalledWith({ top: 0, behavior: 'auto' });
  });

  it('leaves the feed where it was when tapped on a screen above it', async () => {
    await act(async () => router.push('/settings'));
    await click(header());
    expect(scroll).not.toHaveBeenCalled();
    expect(feed().scrollTop).toBe(900);
  });
});

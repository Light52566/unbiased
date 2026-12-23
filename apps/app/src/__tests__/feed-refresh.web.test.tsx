import { ExpoRoot } from 'expo-router';
import { getMockContext } from 'expo-router/testing-library';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import TabsLayout from '@/app/(tabs)/_layout';
import FeedScreen from '@/app/(tabs)/index';
import RootLayout from '@/app/_layout';
import { makeArticle, mockFeedPages } from '@/test-utils/mockFeed';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'tr', languageTag: 'tr-TR' }],
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const routes = {
  _layout: RootLayout,
  '(tabs)/_layout': TabsLayout,
  '(tabs)/index': FeedScreen,
};

describe('pull to refresh on web', () => {
  const importMode = process.env.EXPO_ROUTER_IMPORT_MODE;
  let container: HTMLElement;
  let root: Root;
  let fetchMock: ReturnType<typeof mockFeedPages>;

  const list = () => container.querySelector<HTMLElement>('[data-testid="feed-list"]')!;
  const spinner = () => container.querySelector('[data-testid="refresh-spinner"]');
  /** Lets requests settle until the text is on screen. */
  const waitForText = async (text: string) => {
    for (let i = 0; i < 50 && !container.textContent?.includes(text); i++) {
      await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));
    }
    expect(container.textContent).toContain(text);
  };
  const touch = async (type: string, x = 0, y = 0) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    const point = { identifier: 0, target: list(), clientX: x, clientY: y, pageX: x, pageY: y };
    const touches = type === 'touchend' ? [] : [point];
    Object.assign(event, { touches, changedTouches: [point], targetTouches: touches });
    await act(async () => void list().dispatchEvent(event));
    return event;
  };

  beforeEach(async () => {
    process.env.EXPO_ROUTER_IMPORT_MODE = 'sync';
    fetchMock = mockFeedPages(
      { items: [makeArticle(1, { title: 'Eski haber' })], nextCursor: null },
      { items: [makeArticle(2, { title: 'Yeni haber' })], nextCursor: null },
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(<ExpoRoot context={getMockContext(routes)} location="/" />));
    await waitForText('Eski haber');
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.innerHTML = '';
    if (importMode === undefined) delete process.env.EXPO_ROUTER_IMPORT_MODE;
    else process.env.EXPO_ROUTER_IMPORT_MODE = importMode;
  });

  it('loads new stories when pulled down from the top and released', async () => {
    await touch('touchstart', 0, 100);
    const move = await touch('touchmove', 0, 300);
    expect(move.defaultPrevented).toBe(true);
    expect(spinner()).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await touch('touchend');
    await waitForText('Yeni haber');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(spinner()).toBeNull();
  });

  it('does nothing after a short pull', async () => {
    await touch('touchstart', 0, 100);
    await touch('touchmove', 0, 140);
    await touch('touchend');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(spinner()).toBeNull();
  });

  it('leaves scrolling alone when the page is not at the top', async () => {
    window.scrollTo(0, 50);
    await touch('touchstart', 0, 100);
    const move = await touch('touchmove', 0, 300);
    await touch('touchend');

    expect(move.defaultPrevented).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('ignores sideways swipes', async () => {
    await touch('touchstart', 0, 100);
    const move = await touch('touchmove', 200, 120);
    await touch('touchmove', 200, 400);
    await touch('touchend');

    expect(move.defaultPrevented).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

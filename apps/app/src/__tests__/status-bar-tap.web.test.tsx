import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { useStatusBarTap } from '@/components/useStatusBarTap';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) Safari/604.1';
const ANDROID = 'Mozilla/5.0 (Linux; Android 16) Chrome/143.0 Mobile Safari/537.36';

function Screen() {
  useStatusBarTap();
  return (
    <>
      <div data-testid="list" />
      <textarea />
    </>
  );
}

describe('status bar tap on web', () => {
  let container: HTMLElement;
  let root: Root;
  let list: HTMLElement;
  const scroll = jest.fn(function (this: Element, options: ScrollToOptions) {
    this.scrollTop = options.top!;
  });

  /** Moves the page, as Safari does on a tap or a drag. jsdom does not scroll. */
  const movePage = (y: number) => {
    Object.defineProperty(window, 'scrollY', { value: y, configurable: true });
    window.dispatchEvent(new Event('scroll'));
  };
  const touch = (type: 'touchstart' | 'touchend') =>
    window.dispatchEvent(Object.assign(new Event(type), { touches: [] }));

  async function open(userAgent: string) {
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);
    await act(async () => root.render(<Screen />));
    list = container.querySelector<HTMLElement>('[data-testid="list"]')!;
    list.scrollTop = 900;
  }

  beforeEach(() => {
    jest.useFakeTimers();
    scroll.mockClear();
    Element.prototype.scroll = scroll as unknown as typeof Element.prototype.scroll;
    jest
      .spyOn(window, 'scrollTo')
      .mockImplementation(((_x: number, y: number) => movePage(y)) as typeof window.scrollTo);
    movePage(0);
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.innerHTML = '';
    delete (Element.prototype as Partial<Element>).scroll;
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('scrolls the open screen up, every time', async () => {
    await open(IPHONE);
    expect(window.scrollY).toBe(1);
    for (let tap = 0; tap < 2; tap++) {
      list.scrollTop = 900;
      movePage(0);
      expect(list.scrollTop).toBe(0);
      jest.advanceTimersByTime(200);
      expect(window.scrollY).toBe(1);
    }
  });

  it('leaves the screen alone when a finger moved the page', async () => {
    await open(IPHONE);
    touch('touchstart');
    movePage(0);
    touch('touchend');
    movePage(0);
    expect(list.scrollTop).toBe(900);
    jest.advanceTimersByTime(1000);
    expect(window.scrollY).toBe(1);
  });

  it('leaves the screen alone while typing and when the keyboard closes', async () => {
    await open(IPHONE);
    const field = container.querySelector('textarea')!;
    field.focus();
    movePage(0);
    field.blur();
    movePage(0);
    expect(list.scrollTop).toBe(900);
  });

  it('does nothing in other browsers', async () => {
    await open(ANDROID);
    expect(window.scrollTo).not.toHaveBeenCalled();
    movePage(0);
    expect(list.scrollTop).toBe(900);
  });
});

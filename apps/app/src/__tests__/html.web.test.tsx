import { renderToStaticMarkup } from 'react-dom/server';

import Root from '@/app/+html';
import { TOP_BARS } from '@/components/pageScrollCss';
import { WEB_FOOTER_ID } from '@/components/WebFooter';
import { themes, type ColorScheme } from '@/theme/tokens';

describe('HTML document', () => {
  const html = renderToStaticMarkup(<Root>content</Root>);
  const page = new DOMParser().parseFromString(html, 'text/html');

  it.each<ColorScheme>(['light', 'dark'])(
    'gives the browser bars the header colour in %s mode',
    (scheme) => {
      const meta = page.querySelector(
        `meta[name="theme-color"][media="(prefers-color-scheme: ${scheme})"]`,
      );
      expect(meta?.getAttribute('content')).toBe(themes[scheme].colors.surface);
    },
  );

  it('paints the page and the top bars, dark when the browser prefers dark', () => {
    // Safari 26 tints the strip behind the clock from a bar fixed to the top, before the body.
    const painted = `html,body,${TOP_BARS}`;
    const css = page.getElementById('page-background')?.textContent;
    expect(css).toBe(
      `${painted}{background-color:${themes.light.colors.surface}}` +
        `@media (prefers-color-scheme:dark){${painted}{background-color:${themes.dark.colors.surface}}}`,
    );
  });

  it('counts both the tabs’ bar and a stack screen’s header as top bars', () => {
    document.body.innerHTML = `
      <div><div id="tabs-bar" data-testid="top-bar"></div><div data-page-scroll></div></div>
      <div>
        <div id="stack-header"><div data-testid="header-scroll-to-top"></div></div>
        <div data-page-scroll></div>
      </div>`;
    const bars = [...document.querySelectorAll(TOP_BARS)].map((element) => element.id);
    expect(bars).toEqual(['tabs-bar', 'stack-header']);
    document.body.innerHTML = '';
  });

  it('hides the legal footer on phone-sized windows', () => {
    const css = page.getElementById('footer-width')?.textContent;
    expect(css).toBe(`@media (max-width:767px){#${WEB_FOOTER_ID}{display:none}}`);
  });

  it('lets the page itself scroll, so Safari can collapse its URL bar', () => {
    const css = [...page.querySelectorAll('style')].map((style) => style.textContent).join('');
    // Expo's default document has both of these; they pin the page to the window.
    expect(css).not.toMatch(/(^|})body{[^}]*overflow:hidden/);
    expect(css).not.toMatch(/[{;]height:100%/);
    expect(css).toContain('#root{display:flex;flex-direction:column;min-height:100vh');
  });

  it('renders the app in the body', () => {
    expect(page.body.textContent).toBe('content');
  });
});

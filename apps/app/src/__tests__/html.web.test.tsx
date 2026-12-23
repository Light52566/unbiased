import { renderToStaticMarkup } from 'react-dom/server';

import Root from '@/app/+html';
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

  it('paints the page behind the app, dark when the browser prefers dark', () => {
    const css = page.getElementById('page-background')?.textContent;
    expect(css).toBe(
      `html{--surface:${themes.light.colors.surface}}` +
        `@media (prefers-color-scheme:dark){html{--surface:${themes.dark.colors.surface}}}` +
        'html,body{background-color:var(--surface)}',
    );
  });

  it('gives the bar at the top a colour of its own, which Safari shows behind the clock', () => {
    const css = page.getElementById('page-scroll')?.textContent;
    expect(css).toMatch(/div\[data-testid="top-bar"\],[^{}]*\{background-color:var\(--surface\)\}/);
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

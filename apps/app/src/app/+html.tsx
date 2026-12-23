import { useServerDocumentContext } from 'expo-router/html';
import type { PropsWithChildren } from 'react';

import { pageScrollCss, TOP_BARS } from '@/components/pageScrollCss';
import { WEB_FOOTER_ID } from '@/components/WebFooter';
import { themes } from '@/theme/tokens';

// The page behind the app. Mobile browsers paint their bars and the notch and home-indicator
// areas with it: Safari on iOS 26 takes the body background, older Safari and Chrome on
// Android take `theme-color`. Without either they are white, also in dark mode.
// Safari 26 takes the background of a bar fixed to the top of the window before the body's,
// so the top bars get it too (see `TOP_BARS`).
// `surface` is the colour of the header and the footer, so the bars continue them.
// Media queries, because the server cannot see the reader's setting (see `useTheme`).
const light = themes.light.colors.surface;
const dark = themes.dark.colors.surface;
const painted = `html,body,${TOP_BARS}`;
const pageBackgroundCss =
  `${painted}{background-color:${light}}` +
  `@media (prefers-color-scheme:dark){${painted}{background-color:${dark}}}`;

// A media query, not the window size in React: the server does not know the size, so the
// footer would show for a moment on every phone.
const footerCss = `@media (max-width:767px){#${WEB_FOOTER_ID}{display:none}}`;

/** The HTML document around every page of the web build. Runs on the server only. */
export default function Root({ children }: PropsWithChildren) {
  // What Expo adds to the page (metadata, scripts), as in its default document.
  const { htmlAttributes, headNodes, bodyAttributes, bodyNodes } = useServerDocumentContext();
  return (
    <html lang="en" {...htmlAttributes}>
      <head>
        <meta charSet="utf-8" />
        <meta httpEquiv="X-UA-Compatible" content="IE=edge" />
        <meta name="viewport" content="width=device-width, initial-scale=1, shrink-to-fit=no" />
        <meta name="theme-color" media="(prefers-color-scheme: light)" content={light} />
        <meta name="theme-color" media="(prefers-color-scheme: dark)" content={dark} />
        <style id="page-scroll" dangerouslySetInnerHTML={{ __html: pageScrollCss }} />
        <style id="page-background" dangerouslySetInnerHTML={{ __html: pageBackgroundCss }} />
        <style id="footer-width" dangerouslySetInnerHTML={{ __html: footerCss }} />
        {headNodes}
      </head>
      <body {...bodyAttributes}>
        {children}
        {bodyNodes}
      </body>
    </html>
  );
}

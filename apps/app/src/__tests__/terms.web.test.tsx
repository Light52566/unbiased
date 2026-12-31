import { ExpoRoot } from 'expo-router';
import { getMockContext } from 'expo-router/testing-library';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

import RootLayout from '@/app/_layout';
import KvkkScreen from '@/app/kvkk';
import PrivacyScreen from '@/app/privacy';
import TermsScreen from '@/app/terms';
import { WEB_FOOTER_ID } from '@/components/WebFooter';
import { resources } from '@/i18n';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'en', languageTag: 'en-US' }],
}));

// Tell React this test drives updates through act().
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const routes = {
  _layout: RootLayout,
  privacy: PrivacyScreen,
  kvkk: KvkkScreen,
  terms: TermsScreen,
};
const { en } = resources;

describe('terms of service on web', () => {
  const importMode = process.env.EXPO_ROUTER_IMPORT_MODE;
  beforeEach(() => {
    process.env.EXPO_ROUTER_IMPORT_MODE = 'sync';
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({}),
      text: async () => '{}',
    })) as unknown as typeof fetch;
  });
  afterEach(() => {
    document.body.innerHTML = '';
    if (importMode === undefined) delete process.env.EXPO_ROUTER_IMPORT_MODE;
    else process.env.EXPO_ROUTER_IMPORT_MODE = importMode;
  });

  it('opens at /terms and is linked from the footer next to the privacy links', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () =>
      root.render(<ExpoRoot context={getMockContext(routes)} location="/terms" />),
    );

    for (const section of en.terms.sections) expect(container.textContent).toContain(section.title);
    const footer = container.querySelector(`#${WEB_FOOTER_ID}`);
    const links = Array.from(footer!.querySelectorAll('a')).map((a) => [
      a.textContent,
      a.getAttribute('href'),
    ]);
    expect(links).toEqual([
      [en.privacy.link, '/privacy'],
      [en.privacy.kvkkLink, '/kvkk'],
      [en.terms.link, '/terms'],
    ]);

    await act(async () => root.unmount());
  });
});

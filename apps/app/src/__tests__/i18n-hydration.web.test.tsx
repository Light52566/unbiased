import { act } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { useTranslation } from 'react-i18next';
import { Text } from 'react-native';

import { i18n, resources, setLocale, useDeviceLocale } from '@/i18n';

// The browser reports Turkish; jest.mock is hoisted above the imports, so i18n
// initialises with this locale available.
jest.mock('expo-localization', () => ({
  getLocales: jest.fn(() => [{ languageCode: 'tr', languageTag: 'tr-TR' }]),
}));

// Tell React this test drives updates through act().
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Stands in for the root layout: applies the device language and shows a string. */
function Probe() {
  useDeviceLocale();
  const { t } = useTranslation();
  return <Text>{t('tabs.feed')}</Text>;
}

describe('i18n on web with a Turkish browser', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('hydrates the English server HTML without a mismatch, then switches to Turkish', async () => {
    // The server cannot see the browser language, so the page is prerendered in English.
    const html = renderToString(<Probe />);
    expect(html).toContain(resources.en.tabs.feed);
    expect(html).not.toContain(resources.tr.tabs.feed);

    const container = document.createElement('div');
    container.innerHTML = html;
    document.body.appendChild(container);

    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    const recoverable = jest.fn();
    await act(async () => {
      hydrateRoot(container, <Probe />, { onRecoverableError: recoverable });
    });

    // React #418 surfaces as a recoverable error (and a console error in development).
    expect(recoverable).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
    expect(container.textContent).toBe(resources.tr.tabs.feed);
    expect(i18n.language).toBe('tr');
  });

  it('applies the device language only once, so a choice made in settings sticks', async () => {
    await act(() => setLocale('en'));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => root.render(<Probe />));

    expect(container.textContent).toBe(resources.en.tabs.feed);
    await act(async () => root.unmount());
  });
});

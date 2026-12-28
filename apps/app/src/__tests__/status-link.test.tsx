import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';
import { Linking } from 'react-native';

import RootLayout from '@/app/_layout';
import SettingsScreen from '@/app/(tabs)/settings';
import { statusPageUrl } from '@/components/StatusLink';
import { resources, setLocale, type Locale } from '@/i18n';

const routes = { _layout: RootLayout, settings: SettingsScreen };
const STATUS_URL = 'https://status.example.org';

const respond = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;

beforeEach(() => {
  global.fetch = jest.fn(async (url: string) =>
    url.endsWith('/me/settings')
      ? respond({ sources: null, axes: null, savedFeeds: null })
      : respond({ sources: [], axes: [] }),
  ) as unknown as typeof fetch;
});

afterEach(async () => {
  delete process.env.EXPO_PUBLIC_STATUS_URL;
  await act(() => setLocale('en'));
});

async function openSettings(locale: Locale) {
  await renderRouter(routes, { initialUrl: '/settings' });
  await act(() => setLocale(locale));
  await screen.findByText(resources[locale].settings.sources);
}

describe.each(['en', 'tr'] as const)('Service status link (%s)', (locale) => {
  const label = resources[locale].settings.status;

  it('is hidden when no status page address is set', async () => {
    await openSettings(locale);
    expect(screen.queryByText(label)).toBeNull();
  });

  it('opens the status page when one is set', async () => {
    process.env.EXPO_PUBLIC_STATUS_URL = STATUS_URL;
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    openURL.mockClear();
    await openSettings(locale);

    await fireEvent.press(screen.getByRole('link', { name: label }));

    expect(openURL).toHaveBeenCalledWith(STATUS_URL);
  });
});

describe('statusPageUrl', () => {
  it('accepts only http(s) addresses', () => {
    expect(statusPageUrl(undefined)).toBeNull();
    expect(statusPageUrl('  ')).toBeNull();
    expect(statusPageUrl('javascript:alert(1)')).toBeNull();
    expect(statusPageUrl(' https://status.example.org ')).toBe(STATUS_URL);
  });
});

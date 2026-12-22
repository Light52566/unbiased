import type { AdminSource, Source } from '@unbiased/shared';
import { renderRouter, screen } from 'expo-router/testing-library';
import { Appearance } from 'react-native';

import { writeAdminToken } from '@/admin/api';
import { apiBaseUrl } from '@/api/client';
import AdminScreen from '@/app/admin';
import RootLayout from '@/app/_layout';
import SourcesScreen from '@/app/sources';
import { resources } from '@/i18n';
import { switchColors } from '@/theme/switchColors';
import { themes, type ColorScheme } from '@/theme/tokens';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'en', languageTag: 'en-US', regionCode: 'US' }],
}));

const routes = { _layout: RootLayout, sources: SourcesScreen, admin: AdminScreen };

const haber: Source = {
  id: '00000000-0000-4000-9000-000000000002',
  name: 'Örnek Haber',
  url: 'https://haber.example.com.tr/',
  country: 'TR',
  language: 'tr',
  ownership: null,
  isCurated: true,
};
const adminHaber: AdminSource = {
  id: haber.id,
  name: haber.name,
  url: haber.url,
  country: 'TR',
  language: 'tr',
  hasFeed: true,
  active: true,
  orphaned: false,
  isCurated: true,
  inFreePlan: true,
  articlesLast7Days: 3,
  lastFetchedAt: null,
};

const respond = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;

afterEach(() => {
  jest.restoreAllMocks();
  writeAdminToken(null);
});

describe.each<ColorScheme>(['light', 'dark'])('Switch colours in %s mode', (scheme) => {
  const { colors } = themes[scheme];

  beforeEach(() => {
    jest.spyOn(Appearance, 'getColorScheme').mockReturnValue(scheme);
  });

  it('puts the primary colour on the track when on, and sets the web thumb', () => {
    const c = switchColors(themes[scheme]);
    expect(c.trackColor).toEqual({ false: colors.border, true: colors.primary });
    expect(c.ios_backgroundColor).toBe(colors.border);
    // The web default thumb is teal; it must be set too.
    expect(c.activeThumbColor).toBe(c.thumbColor);
    expect(c.thumbColor).not.toBe(colors.primary);
  });

  it('uses the theme on the Sources screen', async () => {
    global.fetch = jest.fn(async () => respond({ sources: [haber] })) as unknown as typeof fetch;
    await renderRouter(routes, { initialUrl: '/sources' });

    const toggle = await screen.findByRole('switch', { name: haber.name });
    expect(toggle.props.onTintColor).toBe(colors.primary);
    expect(toggle.props.tintColor).toBe(colors.border);
    expect(toggle.props.thumbTintColor).toBe(switchColors(themes[scheme]).thumbColor);
  });

  it('uses the theme on the Admin screen', async () => {
    writeAdminToken('owner-token-0123456789abcdef');
    global.fetch = jest.fn(async (url: string) =>
      respond(url.startsWith(`${apiBaseUrl}/admin/sources`) ? { sources: [adminHaber] } : {}),
    ) as unknown as typeof fetch;
    await renderRouter(routes, { initialUrl: '/admin' });

    const name = resources.en.admin.sources.switch.replace('{{name}}', haber.name);
    const toggle = await screen.findByRole('switch', { name });
    expect(toggle.props.onTintColor).toBe(colors.primary);
    expect(toggle.props.tintColor).toBe(colors.border);
  });
});

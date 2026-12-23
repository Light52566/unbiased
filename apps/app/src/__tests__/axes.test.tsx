import { fireEvent, renderRouter, screen, waitFor } from 'expo-router/testing-library';

import { apiBaseUrl } from '@/api/client';
import { DEMO_AXES } from '@/api/demo';
import RootLayout from '@/app/_layout';
import SettingsScreen from '@/app/(tabs)/settings';
import {
  biasDisplay,
  DEFAULT_AXIS_PREFS,
  parseAxisPrefs,
  selectedAxes,
  serializeAxisPrefs,
  withBiasDisplay,
  withSelectedAxes,
} from '@/axes/prefs';
import { readStoredAxes, writeStoredAxes } from '@/axes/storage';
import { resetAxisPrefsMemory } from '@/axes/useAxisPrefs';
import { resources } from '@/i18n';

// A phone set to Turkish, so the test also checks the Turkish texts.
jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'tr', languageTag: 'tr-TR', regionCode: 'TR' }],
}));

const tr = resources.tr;
const respond = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;

function mockApi() {
  const fetchMock = jest.fn(async (url: string) => {
    if (url === `${apiBaseUrl}/axes`) return respond({ axes: DEMO_AXES });
    if (url.startsWith(`${apiBaseUrl}/sources`)) return respond({ sources: [] });
    return respond({ error: 'not_found' });
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

const renderSettings = () =>
  renderRouter({ _layout: RootLayout, settings: SettingsScreen }, { initialUrl: '/settings' });

describe('axis prefs', () => {
  it('shows every axis by default and on damaged data', () => {
    expect(selectedAxes(DEFAULT_AXIS_PREFS)).toEqual([
      'economic',
      'social',
      'government_alignment',
    ]);
    expect(parseAxisPrefs('not json')).toEqual(DEFAULT_AXIS_PREFS);
    expect(parseAxisPrefs('{"version":9}')).toEqual(DEFAULT_AXIS_PREFS);
  });

  it('round-trips and keeps hidden axes this version does not know', () => {
    const prefs = parseAxisPrefs(JSON.stringify({ version: 1, hidden: ['social', 'religious'] }));
    expect(selectedAxes(prefs)).toEqual(['economic', 'government_alignment']);

    const next = withSelectedAxes(prefs, ['government_alignment']);
    expect(next.hidden).toEqual(['economic', 'social', 'religious']);
    expect(parseAxisPrefs(serializeAxisPrefs(next))).toEqual(next);
  });

  it('keeps the bias display, defaulting to meters', () => {
    expect(biasDisplay(DEFAULT_AXIS_PREFS)).toBe('meters');
    const tags = withBiasDisplay({ hidden: ['social'] }, 'tags');
    expect(tags).toEqual({ hidden: ['social'], display: 'tags' });
    expect(parseAxisPrefs(serializeAxisPrefs(tags))).toEqual(tags);
    expect(withSelectedAxes(tags, ['economic']).display).toBe('tags');
    // Meters are left out of the file, so it reads as before.
    expect(serializeAxisPrefs(withBiasDisplay(tags, 'meters'))).toBe(
      '{"version":1,"hidden":["social"]}',
    );
    // A display from a newer app falls back to meters but keeps the axis choice.
    expect(parseAxisPrefs('{"version":1,"hidden":["social"],"display":"stars"}')).toEqual({
      hidden: ['social'],
    });
  });
});

describe('settings: bias axes', () => {
  it('lists the axes in Turkish with every axis on', async () => {
    mockApi();
    await renderSettings();

    expect(await screen.findByText(tr.axes.title)).toBeTruthy();
    const economic = await screen.findByRole('checkbox', { name: 'Ekonomik' });
    expect(economic.props.accessibilityState).toEqual({ checked: true });
    expect(screen.getAllByRole('checkbox')).toHaveLength(3);
  });

  it('saves the choice on the device and restores it after a restart', async () => {
    mockApi();
    const view = await renderSettings();

    await fireEvent.press(await screen.findByRole('checkbox', { name: 'Toplumsal' }));

    await waitFor(() => expect(writeStoredAxes).toHaveBeenCalled());
    expect(selectedAxes(parseAxisPrefs(await readStoredAxes()))).toEqual([
      'economic',
      'government_alignment',
    ]);

    await view.unmount();
    resetAxisPrefsMemory();
    await renderSettings();
    const social = await screen.findByRole('checkbox', { name: 'Toplumsal' });
    expect(social.props.accessibilityState).toEqual({ checked: false });
  });

  it('switches feed cards to tags and saves it on the device', async () => {
    mockApi();
    await renderSettings();

    const meters = await screen.findByRole('radio', { name: tr.axes.display.meters });
    expect(meters.props.accessibilityState).toEqual({ checked: true });
    await fireEvent.press(screen.getByRole('radio', { name: tr.axes.display.tags }));

    await waitFor(async () =>
      expect(biasDisplay(parseAxisPrefs(await readStoredAxes()))).toBe('tags'),
    );
    expect(
      screen.getByRole('radio', { name: tr.axes.display.tags }).props.accessibilityState,
    ).toEqual({ checked: true });
  });

  it('offers a retry when the axes cannot load', async () => {
    const fetchMock = jest.fn(async () => {
      throw new Error('offline');
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    await renderSettings();

    expect(await screen.findByText(tr.axes.error, {}, { timeout: 5000 })).toBeTruthy();
    mockApi();
    await fireEvent.press(screen.getByRole('button', { name: tr.axes.retry }));
    expect(await screen.findByRole('checkbox', { name: 'Ekonomik' })).toBeTruthy();
  });
});

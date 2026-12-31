import { screen } from '@testing-library/react-native';
import { renderRouter } from 'expo-router/testing-library';
import { StyleSheet } from 'react-native';

import { FirstRunIntro } from '@/components/FirstRunIntro';
import IntroScreen from '@/app/intro';
import { resources } from '@/i18n';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'tr', languageTag: 'tr-TR' }],
}));

const { setSeenForTests } = jest.requireMock<{ setSeenForTests(seen: boolean): void }>(
  '@/intro/storage',
);

// An iPhone with a Dynamic Island: 59 pt under the status bar, 34 pt over the home indicator.
jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual<object>('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 59, bottom: 34, left: 0, right: 0 }),
}));

beforeEach(() => setSeenForTests(false));

it('keeps the first-run screens clear of the status bar and the home indicator', async () => {
  await renderRouter({ index: FirstRunIntro }, { initialUrl: '/' });

  expect(await screen.findByText(resources.tr.intro.pages.axes.title)).toBeTruthy();
  const modal = screen.getByTestId('first-run');
  expect(StyleSheet.flatten(modal.props.style)).toMatchObject({
    paddingTop: 59,
    paddingBottom: 34,
  });
  expect(modal).toContainElement(screen.getByTestId('intro'));
});

it('adds no space to the introduction opened from Settings, which has a header', async () => {
  await renderRouter({ intro: IntroScreen }, { initialUrl: '/intro' });

  expect(await screen.findByTestId('intro')).toBeTruthy();
  expect(screen.queryByTestId('first-run')).toBeNull();
});

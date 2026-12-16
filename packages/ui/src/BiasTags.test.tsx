import { render, screen } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';

import { type BiasBucket, biasBucket } from './BiasTags';
import { StoryCard, type StoryCardMeter } from './StoryCard';

describe('biasBucket', () => {
  it.each<[number, BiasBucket]>([
    [-1, 'farNegative'],
    [-0.6, 'farNegative'],
    [-0.59, 'negative'],
    [-0.2, 'negative'],
    [-0.19, 'centre'],
    [0, 'centre'],
    [0.19, 'centre'],
    [0.2, 'positive'],
    [0.59, 'positive'],
    [0.6, 'farPositive'],
    [1, 'farPositive'],
  ])('puts %p in %s', (value, bucket) => {
    expect(biasBucket(value)).toBe(bucket);
  });

  it('reads a missing number as centre', () => {
    expect(biasBucket(Number.NaN)).toBe('centre');
  });
});

const colors = {
  track: '#eee',
  band: '#ccc',
  marker: '#24d',
  text: '#000',
  textMuted: '#555',
  border: '#ddd',
};

const meters: StoryCardMeter[] = [
  {
    axis: {
      id: 'economic',
      name: { en: 'Economic', tr: 'Ekonomik' },
      negativePole: { en: 'Left', tr: 'Sol' },
      positivePole: { en: 'Right', tr: 'Sağ' },
    },
    value: -0.7,
    calibrated: true,
  },
  {
    axis: {
      id: 'government_alignment',
      name: { en: 'Government alignment', tr: 'Hükümete yakınlık' },
      negativePole: { en: 'Opposition', tr: 'Muhalefet' },
      positivePole: { en: 'Pro-government', tr: 'Hükümet yanlısı' },
    },
    value: 0.3,
    calibrated: false,
  },
];

const trLabels: Record<string, Record<BiasBucket, string>> = {
  economic: {
    farNegative: 'Aşırı sol',
    negative: 'Sol',
    centre: 'Merkez',
    positive: 'Sağ',
    farPositive: 'Aşırı sağ',
  },
  government_alignment: {
    farNegative: 'Güçlü muhalif',
    negative: 'Muhalif',
    centre: 'Tarafsız',
    positive: 'Hükümet yanlısı',
    farPositive: 'Güçlü hükümet yanlısı',
  },
};

const article = {
  title: 'Merkez Bankası faizi sabit tuttu',
  summary: 'Karar beklentilere uygun.',
  country: 'TR',
  language: 'tr',
  publishedAt: '2026-12-01T09:00:00Z',
};

describe('StoryCard with tags', () => {
  it('shows one Turkish tag per axis instead of the meters', async () => {
    await render(
      <StoryCard
        article={article}
        locale="tr"
        colors={{ surface: '#fff', text: '#000', textMuted: '#555', border: '#ddd' }}
        bias={{ meters, colors, tags: (axis, bucket) => trLabels[axis]![bucket] }}
      />,
    );

    expect(screen.queryByTestId('bias-meter')).toBeNull();
    expect(screen.getByTestId('bias-tags')).toBeTruthy();
    expect(screen.getByText('Aşırı sol')).toBeTruthy();
    expect(screen.getByText('Hükümet yanlısı')).toBeTruthy();
    expect(screen.getByLabelText('Ekonomik: Aşırı sol')).toBeTruthy();
    expect(
      screen.getByLabelText('Hükümete yakınlık: Hükümet yanlısı. Kalibre edilmedi'),
    ).toBeTruthy();

    // The tags wrap on narrow screens.
    expect(StyleSheet.flatten(screen.getByTestId('bias-tags').props.style)).toMatchObject({
      flexDirection: 'row',
      flexWrap: 'wrap',
    });
    // Uncalibrated scores get a hollow tag, like the meter's hollow marker.
    const hollow = StyleSheet.flatten(
      screen.getByTestId('bias-tag-government_alignment').props.style,
    );
    expect(hollow).toMatchObject({ backgroundColor: 'transparent', borderStyle: 'dashed' });
    const filled = StyleSheet.flatten(screen.getByTestId('bias-tag-economic').props.style);
    expect(filled.backgroundColor).toBe(colors.track);
  });

  it('keeps the meters without a tag label', async () => {
    await render(
      <StoryCard
        article={article}
        locale="tr"
        colors={{ surface: '#fff', text: '#000', textMuted: '#555', border: '#ddd' }}
        bias={{ meters, colors }}
      />,
    );
    expect(screen.getAllByTestId('bias-meter')).toHaveLength(2);
    expect(screen.queryByTestId('bias-tags')).toBeNull();
  });
});

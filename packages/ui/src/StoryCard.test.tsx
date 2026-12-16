import { fireEvent, render, screen, within } from '@testing-library/react-native';
import { Text } from 'react-native';

import { formatPublishedAt, StoryCard, SUMMARY_MAX_LINES } from './StoryCard';

const colors = { surface: '#fff', text: '#000', textMuted: '#555', border: '#ddd' };

const article = {
  title: 'Merkez Bankası faiz kararını açıkladı',
  summary: 'Politika faizi yüzde 40 olarak sabit bırakıldı.',
  country: 'TR',
  language: 'tr',
  publishedAt: '2026-12-07T09:00:00.000Z',
};

describe('StoryCard', () => {
  it('shows the headline, summary, country, language and date', async () => {
    await render(<StoryCard article={article} locale="tr" colors={colors} />);

    expect(screen.getByText(article.title)).toBeTruthy();
    expect(screen.getByText(article.summary)).toBeTruthy();
    expect(screen.getByText(/^TR · tr · /)).toBeTruthy();
  });

  it('names the outlet above the headline', async () => {
    await render(
      <StoryCard article={article} sourceName="Cumhuriyet" locale="tr" colors={colors} />,
    );

    expect(screen.getByTestId('story-card-source').props.children).toBe('Cumhuriyet');
  });

  it('shows no outlet line when the name is not given', async () => {
    await render(<StoryCard article={article} locale="tr" colors={colors} />);

    expect(screen.queryByTestId('story-card-source')).toBeNull();
  });

  it('clamps the summary to six lines, not three', async () => {
    await render(<StoryCard article={article} locale="tr" colors={colors} />);

    expect(SUMMARY_MAX_LINES).toBe(6);
    expect(screen.getByText(article.summary).props.numberOfLines).toBe(SUMMARY_MAX_LINES);
  });

  it('leaves out the summary when there is none', async () => {
    await render(<StoryCard article={{ ...article, summary: null }} locale="en" colors={colors} />);

    expect(screen.queryByText(article.summary)).toBeNull();
  });

  it('calls onPress when tapped', async () => {
    const onPress = jest.fn();
    await render(<StoryCard article={article} locale="en" colors={colors} onPress={onPress} />);

    await fireEvent.press(screen.getByRole('link'));

    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('shows the footer inside the card, and a tap on it does not open the story', async () => {
    const onPress = jest.fn();
    const onSave = jest.fn();
    await render(
      <StoryCard
        article={article}
        locale="tr"
        colors={colors}
        onPress={onPress}
        footer={<Text onPress={onSave}>Kaydet</Text>}
      />,
    );

    const card = screen.getByTestId('story-card');
    expect(within(card).getByTestId('story-card-footer')).toBeTruthy();
    expect(within(card).getByText('Kaydet')).toBeTruthy();
    expect(within(screen.getByRole('link')).queryByText('Kaydet')).toBeNull();

    await fireEvent.press(screen.getByText('Kaydet'));

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onPress).not.toHaveBeenCalled();
  });

  it('has no footer when none is given', async () => {
    await render(<StoryCard article={article} locale="tr" colors={colors} />);

    expect(screen.queryByTestId('story-card-footer')).toBeNull();
  });
});

describe('StoryCard bias meters', () => {
  const meterColors = {
    track: '#eee',
    band: '#ccd',
    marker: '#24d',
    text: '#000',
    textMuted: '#555',
    border: '#ddd',
  };
  const meters = [
    {
      axis: {
        id: 'economic' as const,
        name: { en: 'Economic', tr: 'Ekonomik' },
        negativePole: { en: 'Left', tr: 'Sol' },
        positivePole: { en: 'Right', tr: 'Sağ' },
      },
      value: -0.4,
      calibrated: true,
    },
    {
      axis: {
        id: 'government_alignment' as const,
        name: { en: 'Government alignment', tr: 'Hükümete yakınlık' },
        negativePole: { en: 'Opposition', tr: 'Muhalif' },
        positivePole: { en: 'Government-aligned', tr: 'Hükümet yanlısı' },
      },
      value: 0.6,
      calibrated: false,
    },
  ];

  it('shows only the selected axes', async () => {
    await render(
      <StoryCard
        article={article}
        locale="tr"
        colors={colors}
        bias={{ meters, visibleAxes: ['government_alignment'], colors: meterColors }}
      />,
    );

    expect(screen.getAllByTestId('bias-meter')).toHaveLength(1);
    expect(screen.getByText('Hükümete yakınlık')).toBeTruthy();
    expect(screen.queryByText('Ekonomik')).toBeNull();
  });

  it('shows every meter when no selection is given, and none when nothing is selected', async () => {
    const view = await render(
      <StoryCard
        article={article}
        locale="en"
        colors={colors}
        bias={{ meters, colors: meterColors }}
      />,
    );
    expect(screen.getAllByTestId('bias-meter')).toHaveLength(2);

    await view.rerender(
      <StoryCard
        article={article}
        locale="en"
        colors={colors}
        bias={{ meters, visibleAxes: [], colors: meterColors }}
      />,
    );
    expect(screen.queryAllByTestId('bias-meter')).toHaveLength(0);
  });
});

describe('formatPublishedAt', () => {
  it('formats for the locale and keeps unparseable input as is', () => {
    expect(formatPublishedAt('2026-12-07T09:00:00.000Z', 'en')).toMatch(/2026/);
    expect(formatPublishedAt('not a date', 'en')).toBe('not a date');
  });
});

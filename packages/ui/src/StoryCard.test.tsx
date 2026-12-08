import { fireEvent, render, screen } from '@testing-library/react-native';

import { formatPublishedAt, StoryCard } from './StoryCard';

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
});

describe('formatPublishedAt', () => {
  it('formats for the locale and keeps unparseable input as is', () => {
    expect(formatPublishedAt('2026-12-07T09:00:00.000Z', 'en')).toMatch(/2026/);
    expect(formatPublishedAt('not a date', 'en')).toBe('not a date');
  });
});

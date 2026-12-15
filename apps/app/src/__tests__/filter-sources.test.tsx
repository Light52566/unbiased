import { QueryClientProvider } from '@tanstack/react-query';
import type { Filter, Source } from '@unbiased/shared';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { useState } from 'react';

import { makeQueryClient } from '@/api/queryClient';
import { FeedFilters } from '@/components/FeedFilters';
import { resources } from '@/i18n';
import { mockFeedPages } from '@/test-utils/mockFeed';

// A Turkish reader: the country rows must come out in Turkish.
jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'tr', languageTag: 'tr-TR' }],
}));

const tr = resources.tr.filters;

const source = (n: number, name: string, country: string, language: string): Source => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  name,
  url: `https://s${n}.example`,
  country,
  language,
  ownership: null,
  isCurated: true,
});
const haber = source(1, 'Haber Gazetesi', 'TR', 'tr');
const ekonomi = source(2, 'Ekonomi Postası', 'TR', 'tr');
const ledger = source(3, 'Daily Ledger', 'US', 'en');
const sources = [haber, ekonomi, ledger];

const row = (country: string, picked: number, count: number) =>
  tr.sourceCountry
    .replace('{{country}}', country)
    .replace('{{picked}}', String(picked))
    .replace('{{count}}', String(count));
const countryRow = (country: string, picked: number, count: number) =>
  screen.getByRole('button', { name: row(country, picked, count) });

// The sheet with its filter held in state, as the feed screen holds it in the URL.
function Harness({ onFilter }: { onFilter: (filter: Filter) => void }) {
  const [filter, setFilter] = useState<Filter>({});
  return (
    <FeedFilters
      filter={filter}
      onChange={(next) => {
        onFilter(next);
        setFilter(next);
      }}
      sources={sources}
    />
  );
}

describe('sources grouped by country in the filter sheet', () => {
  it('starts collapsed, expands on tap and still picks sources into the filter', async () => {
    mockFeedPages({ items: [], nextCursor: null });
    const onFilter = jest.fn();
    await act(async () =>
      render(
        <QueryClientProvider client={makeQueryClient()}>
          <Harness onFilter={onFilter} />
        </QueryClientProvider>,
      ),
    );
    await act(async () => fireEvent.press(screen.getByLabelText(tr.open)));

    // One collapsed row per country, named in Turkish; no source pills yet.
    expect(countryRow('Türkiye', 0, 2)).toBeCollapsed();
    expect(countryRow('Amerika Birleşik Devletleri', 0, 1)).toBeCollapsed();
    expect(screen.queryByLabelText(haber.name)).toBeNull();
    expect(screen.queryByLabelText(ledger.name)).toBeNull();

    // Tapping a country shows only its sources.
    await act(async () => fireEvent.press(countryRow('Türkiye', 0, 2)));
    expect(countryRow('Türkiye', 0, 2)).toBeExpanded();
    expect(screen.getByLabelText(haber.name)).not.toBeChecked();
    expect(screen.getByLabelText(ekonomi.name)).not.toBeChecked();
    expect(screen.queryByLabelText(ledger.name)).toBeNull();

    // Picking sources updates the filter as before, and the row's count.
    await act(async () => fireEvent.press(screen.getByLabelText(haber.name)));
    expect(onFilter).toHaveBeenLastCalledWith({ sourceIds: [haber.id] });
    expect(screen.getByLabelText(haber.name)).toBeChecked();
    expect(countryRow('Türkiye', 1, 2)).toBeExpanded();
    expect(screen.getByText('1/2')).toBeTruthy();
    await act(async () => fireEvent.press(screen.getByLabelText(ekonomi.name)));
    expect(onFilter).toHaveBeenLastCalledWith({ sourceIds: [haber.id, ekonomi.id] });
    await act(async () => fireEvent.press(screen.getByLabelText(haber.name)));
    expect(onFilter).toHaveBeenLastCalledWith({ sourceIds: [ekonomi.id] });

    // A second country opens on its own; tapping Türkiye again hides its sources.
    await act(async () => fireEvent.press(countryRow('Amerika Birleşik Devletleri', 0, 1)));
    expect(screen.getByLabelText(ledger.name)).toBeTruthy();
    await act(async () => fireEvent.press(countryRow('Türkiye', 1, 2)));
    expect(countryRow('Türkiye', 1, 2)).toBeCollapsed();
    expect(screen.queryByLabelText(ekonomi.name)).toBeNull();
    expect(screen.getByLabelText(ledger.name)).toBeTruthy();
  });

  it('has the row strings in English and Turkish', () => {
    expect(resources.en.filters.sourceCountry).toContain('{{picked}}');
    expect(tr.sourceCountry).toContain('{{picked}}');
  });
});

import {
  CATEGORIES,
  DEFAULT_BALANCE_WEIGHTS,
  type Axis,
  type EventSummary,
  type FeedOrder,
  type Filter,
  type Source,
} from '@unbiased/shared';
import { localize, toggleA11y } from '@unbiased/ui';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { useDialogA11y } from '@/a11y/dialogA11y';
import { useAxes } from '@/axes/useAxisPrefs';
import { AxisBalanceEditor } from '@/components/AxisBalanceEditor';
import { BALANCE_PRESETS, balancedOrder, presetOf, withAxisBalance } from '@/feed/balance';
import {
  filterChips,
  removeChip,
  setAxisBound,
  toggleValue,
  type FilterChip,
} from '@/feed/urlFilter';
import { FILTER_EVENTS_PAGE_SIZE, useEvents } from '@/feed/useEvents';
import { countryName, languageName } from '@/i18n/names';
import { useTheme } from '@/theme/useTheme';

const DAY = 24 * 60 * 60 * 1000;
const DATE_PRESETS = [1, 7, 30];
/** Inner bounds offered on each axis; the poles (-1, +1) are the open ends. */
const AXIS_STEPS = [-0.6, -0.3, 0, 0.3, 0.6];

const unique = (values: string[]) => [...new Set(values)].sort();

export interface FeedFiltersProps {
  filter: Filter;
  onChange: (filter: Filter) => void;
  /** Newest first, or balanced toward a target spread. */
  order?: FeedOrder;
  onOrderChange?: (order: FeedOrder) => void;
  /** Stories have no scores to balance (demo mode): the order controls are disabled with a note. */
  orderUnavailable?: boolean;
  /** Sources the reader can pick from (curated plus their own). */
  sources: readonly Source[];
  /** Controls on the same row as the Filters button, before the chips, e.g. "Save this feed". */
  actions?: ReactNode;
}

/**
 * A "Filters" button and one removable chip per active constraint. The button opens a
 * bottom sheet on phones and a side panel on web; every choice applies at once.
 */
export function FeedFilters({
  filter,
  onChange,
  order = {},
  onOrderChange = () => {},
  orderUnavailable = false,
  sources,
  actions,
}: FeedFiltersProps) {
  const { t, i18n } = useTranslation();
  const { colors, spacing, fontSize, radius } = useTheme();
  const [open, setOpen] = useState(false);
  const dialog = useDialogA11y(open, t('filters.title'));
  // Countries whose sources are shown in the sheet; all start collapsed.
  const [expanded, setExpanded] = useState<string[]>([]);
  // Axes (GET /axes) label the range controls and axis chips; load them only when shown.
  const axesQuery = useAxes({ enabled: open || filter.axisRanges !== undefined });
  const axes = axesQuery.data ?? [];
  // Recent events for the countries and languages picked here, else for the reader's sources.
  const events = useEvents(
    {
      countries: filter.countries ?? unique(sources.map((s) => s.country)),
      languages: filter.languages ?? unique(sources.map((s) => s.language)),
    },
    { enabled: open || filter.eventIds !== undefined, pageSize: FILTER_EVENTS_PAGE_SIZE },
  );
  const eventList = events.data?.pages.flatMap((page) => page.items) ?? [];
  // Titles of picked events, kept so a chip keeps its title when the list moves on.
  // Untranslated (null when untitled) so the placeholder follows the UI language.
  const [eventTitles, setEventTitles] = useState<Record<string, string | null>>({});
  const eventTitle = (event: Pick<EventSummary, 'title'>) =>
    event.title ?? t('filters.untitledEvent');
  const locale = i18n.language;
  const web = Platform.OS === 'web';

  const date = (value: string) => new Date(value).toLocaleDateString(locale);
  const axisName = (id: string) => {
    const axis = axes.find((a) => a.id === id);
    return axis ? localize(axis.name, locale) : id;
  };
  const chipLabel = (chip: FilterChip): string => {
    switch (chip.kind) {
      case 'category': {
        const category = CATEGORIES.find((c) => c.id === chip.value);
        return category ? localize(category.name, locale) : t('filters.unknownCategory');
      }
      case 'source':
        return sources.find((s) => s.id === chip.value)?.name ?? t('filters.unknownSource');
      case 'country':
        return countryName(chip.value, locale);
      case 'language':
        return languageName(chip.value, locale);
      case 'event': {
        const event = eventList.find((e) => e.id === chip.value);
        if (event) return eventTitle(event);
        return chip.value in eventTitles
          ? eventTitle({ title: eventTitles[chip.value] ?? null })
          : t('filters.event');
      }
      case 'from':
        return t('filters.since', { date: date(chip.value) });
      case 'to':
        return t('filters.until', { date: date(chip.value) });
      case 'axis':
        return t('filters.range', {
          axis: axisName(chip.value),
          min: (chip.min ?? -1).toLocaleString(locale),
          max: (chip.max ?? 1).toLocaleString(locale),
        });
    }
  };

  // `checked` undefined makes a plain button; true or false a checkbox.
  // `key` defaults to the label; pass one where labels can repeat (event titles).
  const pill = (
    label: string,
    checked: boolean | undefined,
    onPress: () => void,
    a11y = label,
    key = a11y,
    disabled = false,
  ) => (
    <Pressable
      key={key}
      {...(checked === undefined
        ? {
            accessibilityRole: 'button' as const,
            accessibilityState: disabled ? { disabled } : undefined,
          }
        : toggleA11y('checkbox', checked, { disabled }))}
      accessibilityLabel={a11y}
      onPress={onPress}
      disabled={disabled}
      style={[
        styles.pill,
        disabled && styles.disabled,
        {
          borderColor: checked !== false ? colors.primary : colors.border,
          backgroundColor: colors.surface,
          borderRadius: radius.lg,
          paddingHorizontal: spacing.sm,
        },
      ]}
    >
      <Text
        style={{ color: checked !== false ? colors.primary : colors.text, fontSize: fontSize.sm }}
      >
        {label}
      </Text>
    </Pressable>
  );
  const section = (title: string, children: ReactNode) => (
    <View key={title} style={{ gap: spacing.sm }}>
      <Text style={{ color: colors.text, fontSize: fontSize.md, fontWeight: '600' }}>{title}</Text>
      <View style={[styles.row, { gap: spacing.sm }]}>{children}</View>
    </View>
  );
  const listSection = (
    title: string,
    field: 'countries' | 'languages',
    options: string[],
    label: (value: string) => string,
  ) =>
    options.length > 0
      ? section(
          title,
          options.map((value) =>
            pill(label(value), filter[field]?.includes(value) ?? false, () =>
              onChange(toggleValue(filter, field, value)),
            ),
          ),
        )
      : null;

  // Sources, one collapsed row per country (in the UI language's order); a tap shows its sources.
  const toggleCountry = (country: string) =>
    setExpanded((open) =>
      open.includes(country) ? open.filter((c) => c !== country) : [...open, country],
    );
  const sourceCountries = unique(sources.map((s) => s.country)).sort((a, b) =>
    countryName(a, locale).localeCompare(countryName(b, locale), locale),
  );
  const sourceGroup = (country: string) => {
    const name = countryName(country, locale);
    const options = sources.filter((s) => s.country === country);
    const picked = options.filter((s) => filter.sourceIds?.includes(s.id)).length;
    const isOpen = expanded.includes(country);
    return (
      <View key={country} style={{ gap: spacing.sm }}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: isOpen }}
          aria-expanded={isOpen}
          accessibilityLabel={t('filters.sourceCountry', {
            country: name,
            picked,
            count: options.length,
          })}
          onPress={() => toggleCountry(country)}
          style={[styles.country, { paddingVertical: spacing.xs, gap: spacing.sm }]}
        >
          <Text style={{ color: colors.text, fontSize: fontSize.sm }}>
            {`${isOpen ? '▾' : '▸'} ${name}`}
          </Text>
          <Text
            style={{ color: picked > 0 ? colors.primary : colors.textMuted, fontSize: fontSize.sm }}
          >
            {t('filters.sourceCountryCount', { picked, count: options.length })}
          </Text>
        </Pressable>
        {isOpen ? (
          <View style={[styles.row, { gap: spacing.sm }]}>
            {options.map((s) =>
              pill(
                s.name,
                filter.sourceIds?.includes(s.id) ?? false,
                () => onChange(toggleValue(filter, 'sourceIds', s.id)),
                s.name,
                s.id,
              ),
            )}
          </View>
        ) : null}
      </View>
    );
  };

  const from = filter.dateRange?.from;
  const daysBack = from ? Math.round((Date.now() - Date.parse(from)) / DAY) : undefined;
  const setFrom = (days?: number) => {
    const rest = { ...filter };
    delete rest.dateRange;
    const range = { ...filter.dateRange };
    delete range.from;
    if (days) range.from = new Date(Date.now() - days * DAY).toISOString();
    onChange(range.from || range.to ? { ...rest, dateRange: range } : rest);
  };

  // One control per axis: "Any", then a lower and an upper bound. A pole is an open end.
  const axisSection = (axis: Axis) => {
    const name = localize(axis.name, locale);
    const range = filter.axisRanges?.find((r) => r.axis === axis.id);
    const bound = (end: 'min' | 'max', value: number | undefined, label: string) =>
      pill(
        label,
        range !== undefined && range[end] === value,
        () => onChange(setAxisBound(filter, axis.id, end, value)),
        t('filters.bound', { axis: name, end: t(`filters.${end}`), value: label }),
      );
    const steps = (end: 'min' | 'max') =>
      AXIS_STEPS.map((v) => bound(end, v, v.toLocaleString(locale)));
    const pole = (text: Axis['negativePole']) =>
      t('filters.poleEnd', { pole: localize(text, locale) });
    const row = (end: 'min' | 'max', children: ReactNode[]) => (
      <View style={[styles.row, { gap: spacing.sm }]}>
        <Text style={{ color: colors.text, fontSize: fontSize.sm }}>{t(`filters.${end}`)}</Text>
        {children}
      </View>
    );
    return (
      <View key={axis.id} style={{ gap: spacing.sm }}>
        <Text style={{ color: colors.text, fontSize: fontSize.md, fontWeight: '600' }}>{name}</Text>
        <View style={styles.row}>
          {pill(
            t('filters.anyPosition'),
            range === undefined,
            () => onChange(removeChip(filter, { kind: 'axis', value: axis.id })),
            t('filters.anyOn', { axis: name }),
          )}
        </View>
        {row('min', [bound('min', undefined, pole(axis.negativePole)), ...steps('min')])}
        {row('max', [...steps('max'), bound('max', undefined, pole(axis.positivePole))])}
      </View>
    );
  };

  const balanced = order.sort === 'balanced';
  const preset = presetOf(order);
  const axisTargets = balanced ? Object.keys(order.axisBalance ?? {}).length : 0;
  const balanceLabel = preset ? t(preset[1]) : t('filters.balanceCustom');
  const orderPill = (label: string, checked: boolean, next: () => FeedOrder) =>
    pill(label, checked, () => onOrderChange(next()), label, label, orderUnavailable);
  const orderSections = [
    section(t('filters.order'), [
      orderPill(t('filters.newest'), !balanced || orderUnavailable, () => ({})),
      orderPill(t('filters.balanced'), balanced && !orderUnavailable, () =>
        balancedOrder(preset?.[2] ?? DEFAULT_BALANCE_WEIGHTS),
      ),
      orderUnavailable ? (
        <Text key="orderUnavailable" style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
          {t('filters.orderUnavailable')}
        </Text>
      ) : null,
    ]),
    balanced && !orderUnavailable
      ? section(t('filters.balanceTarget'), [
          ...BALANCE_PRESETS.map(([key, label, weights]) =>
            pill(t(label), preset?.[0] === key, () => onOrderChange(balancedOrder(weights, order))),
          ),
          axisTargets > 0 ? (
            <Text key="axisTargets" style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
              {t('filters.axisTargetsKept', { count: axisTargets })}
            </Text>
          ) : null,
        ])
      : null,
    // Each axis can follow the target above or take one of its own (`balance.<axis>`).
    balanced && !orderUnavailable ? (
      <View key="axisBalance" style={{ gap: spacing.sm }}>
        <Text style={{ color: colors.text, fontSize: fontSize.md, fontWeight: '600' }}>
          {t('filters.axisBalance')}
        </Text>
        <AxisBalanceEditor
          value={order.axisBalance}
          onChange={(axis, weights) => onOrderChange(withAxisBalance(order, axis, weights))}
        />
      </View>
    ) : null,
  ];
  const orderLabel = t('filters.balancedChip', { target: balanceLabel });
  const orderChip =
    balanced && !orderUnavailable
      ? pill(
          `${orderLabel} ✕`,
          undefined,
          () => onOrderChange({}),
          t('filters.remove', { label: orderLabel }),
          'order',
        )
      : null;

  const chips = filterChips(filter);
  return (
    <View testID="feed-filters" style={[styles.row, { gap: spacing.sm }]}>
      {pill(t('filters.open'), undefined, () => setOpen(true))}
      {actions}
      {chips.map((chip) => {
        const label = chipLabel(chip);
        return pill(
          `${label} ✕`,
          undefined,
          () => onChange(removeChip(filter, chip)),
          t('filters.remove', { label }),
          `${chip.kind}:${chip.value}`,
        );
      })}
      {orderChip}
      <Modal
        visible={open}
        transparent
        animationType={web ? 'fade' : 'slide'}
        onRequestClose={() => setOpen(false)}
        // Names the dialog React Native Web's Modal renders; the apps are unchanged.
        {...dialog.modal}
      >
        <View style={[styles.backdrop, web ? styles.side : styles.bottom]}>
          {/* Behind the sheet, not around it, so taps inside the sheet never reach it. */}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('filters.close')}
            onPress={() => setOpen(false)}
            style={StyleSheet.absoluteFill}
          />
          <View
            testID="filter-sheet"
            style={[
              web ? styles.panel : styles.sheet,
              {
                backgroundColor: colors.background,
                padding: spacing.md,
                gap: spacing.md,
                borderRadius: radius.lg,
              },
            ]}
          >
            <Text style={{ color: colors.text, fontSize: fontSize.lg }}>{t('filters.title')}</Text>
            <ScrollView contentContainerStyle={{ gap: spacing.lg }}>
              {/* Order first, events last: the event list is the longest section. */}
              {orderSections}
              {section(
                t('filters.categories'),
                CATEGORIES.map(({ id, name }) =>
                  pill(localize(name, locale), filter.topics?.includes(id) ?? false, () =>
                    onChange(toggleValue(filter, 'topics', id)),
                  ),
                ),
              )}
              {section(t('filters.date'), [
                pill(t('filters.anyTime'), !from, () => setFrom()),
                ...DATE_PRESETS.map((days) =>
                  pill(t('filters.lastDays', { count: days }), daysBack === days, () =>
                    setFrom(days),
                  ),
                ),
              ])}
              {sourceCountries.length > 0 ? (
                <View style={{ gap: spacing.sm }}>
                  <Text style={{ color: colors.text, fontSize: fontSize.md, fontWeight: '600' }}>
                    {t('filters.sources')}
                  </Text>
                  {sourceCountries.map(sourceGroup)}
                </View>
              ) : null}
              {listSection(
                t('filters.countries'),
                'countries',
                unique(sources.map((s) => s.country)),
                (c) => countryName(c, locale),
              )}
              {listSection(
                t('filters.languages'),
                'languages',
                unique(sources.map((s) => s.language)),
                (l) => languageName(l, locale),
              )}
              {axesQuery.data ? (
                axes.map(axisSection)
              ) : axesQuery.isError && !axesQuery.isFetching ? (
                <View style={{ gap: spacing.sm, alignItems: 'flex-start' }}>
                  <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
                    {t('filters.axesError')}
                  </Text>
                  {pill(t('filters.retry'), undefined, () => void axesQuery.refetch())}
                </View>
              ) : (
                <ActivityIndicator
                  accessibilityLabel={t('filters.axesLoading')}
                  color={colors.primary}
                />
              )}
              {section(t('filters.events'), [
                ...eventList.map((event) => {
                  const title = eventTitle(event);
                  return pill(
                    t('filters.eventOption', { title, count: event.articleCount }),
                    filter.eventIds?.includes(event.id) ?? false,
                    () => {
                      setEventTitles((titles) => ({ ...titles, [event.id]: event.title }));
                      onChange(toggleValue(filter, 'eventIds', event.id));
                    },
                    undefined,
                    event.id,
                  );
                }),
                events.hasNextPage
                  ? pill(t('filters.moreEvents'), undefined, () => void events.fetchNextPage())
                  : null,
                events.isPending || events.isFetchingNextPage ? (
                  <ActivityIndicator
                    key="loading"
                    accessibilityLabel={t('feed.loading')}
                    color={colors.primary}
                  />
                ) : events.isError || eventList.length === 0 ? (
                  <Text key="empty" style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
                    {t(events.isError ? 'filters.eventsError' : 'filters.noEvents')}
                  </Text>
                ) : null,
              ])}
            </ScrollView>
            <View style={[styles.row, { gap: spacing.sm }]}>
              {pill(t('filters.clear'), undefined, () => onChange({}))}
              {pill(t('filters.done'), undefined, () => setOpen(false))}
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center' },
  pill: { borderWidth: 1, paddingVertical: 6 },
  country: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  disabled: { opacity: 0.5 },
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.4)' },
  bottom: { justifyContent: 'flex-end' },
  side: { flexDirection: 'row', justifyContent: 'flex-end' },
  sheet: { maxHeight: '85%', borderBottomLeftRadius: 0, borderBottomRightRadius: 0 },
  panel: {
    width: 380,
    maxWidth: '100%',
    height: '100%',
    borderTopRightRadius: 0,
    borderBottomRightRadius: 0,
  },
});

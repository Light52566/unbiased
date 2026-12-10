import {
  AXIS_IDS,
  AXIS_PARAM_PREFIX,
  feedSearchParams,
  FilterSchema,
  type AxisId,
  type AxisRange,
  type Filter,
} from '@unbiased/shared';

/** Search params as Expo Router gives them. */
export type RouteParams = Record<string, string | string[] | undefined>;

/**
 * The filter as route params, in the GET /feed encoding (`feedSearchParams`). Navigate with
 * `router.replace` rather than `setParams`: setParams merges, and writes a param set to
 * `undefined` into the URL as the text "undefined".
 */
export const filterToParams = (filter: Filter): Record<string, string> =>
  Object.fromEntries(feedSearchParams({ filter }));

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

const list = (value: string | undefined) => {
  const items =
    value
      ?.split(',')
      .map((item) => item.trim())
      .filter(Boolean) ?? [];
  return items.length > 0 ? items : undefined;
};

const bound = (value: string | undefined) =>
  value === undefined || value.trim() === '' ? undefined : Number(value);

/** `part` without undefined fields, or `{}` if the shared Filter schema rejects it. */
function valid(part: Record<string, unknown>): Filter {
  const defined = JSON.parse(JSON.stringify(part)) as Filter;
  return FilterSchema.safeParse(defined).success ? defined : {};
}

/**
 * The Filter in URL search params (the inverse of `filterToParams`). A field the API would
 * reject is dropped, so a mistyped shared link still opens with the rest of its filter.
 */
export function filterFromParams(params: RouteParams): Filter {
  const get = (key: string) => first(params[key]);
  const from = get('from') || undefined;
  const to = get('to') || undefined;
  const axisRanges: AxisRange[] = [];
  for (const axis of AXIS_IDS) {
    const value = get(`${AXIS_PARAM_PREFIX}${axis}`);
    const parts = value?.split(',');
    if (parts?.length !== 2) continue;
    axisRanges.push(
      ...(valid({ axisRanges: [{ axis, min: bound(parts[0]), max: bound(parts[1]) }] })
        .axisRanges ?? []),
    );
  }
  return {
    ...valid({ sourceIds: list(get('sourceIds')) }),
    ...valid({ countries: list(get('countries')) }),
    ...valid({ languages: list(get('languages')) }),
    ...(from || to ? valid({ dateRange: { from, to } }) : {}),
    ...valid({ eventIds: list(get('eventIds')) }),
    ...(axisRanges.length > 0 ? { axisRanges } : {}),
  };
}

/** One removable chip per constraint of a filter. */
export type FilterChip =
  | { kind: 'source' | 'country' | 'language' | 'event' | 'from' | 'to'; value: string }
  | { kind: 'axis'; value: AxisId; min?: number; max?: number };

const LISTS = {
  source: 'sourceIds',
  country: 'countries',
  language: 'languages',
  event: 'eventIds',
} as const;

export function filterChips(filter: Filter): FilterChip[] {
  const chips: FilterChip[] = [];
  for (const [kind, field] of Object.entries(LISTS) as [keyof typeof LISTS, keyof Filter][]) {
    for (const value of (filter[field] as string[] | undefined) ?? []) chips.push({ kind, value });
  }
  if (filter.dateRange?.from) chips.push({ kind: 'from', value: filter.dateRange.from });
  if (filter.dateRange?.to) chips.push({ kind: 'to', value: filter.dateRange.to });
  for (const { axis, min, max } of filter.axisRanges ?? []) {
    chips.push({ kind: 'axis', value: axis, min, max });
  }
  return chips;
}

/** `filter` without the constraint `chip` stands for; emptied fields are omitted. */
export function removeChip(filter: Filter, chip: FilterChip): Filter {
  const next: Filter = { ...filter };
  if (chip.kind === 'from' || chip.kind === 'to') {
    const rest = { ...filter.dateRange };
    delete rest[chip.kind];
    if (rest.from || rest.to) next.dateRange = rest;
    else delete next.dateRange;
  } else if (chip.kind === 'axis') {
    next.axisRanges = filter.axisRanges?.filter((r) => r.axis !== chip.value);
    if (!next.axisRanges?.length) delete next.axisRanges;
  } else {
    const field = LISTS[chip.kind];
    const values = filter[field]?.filter((v) => v !== chip.value);
    if (values?.length) next[field] = values;
    else delete next[field];
  }
  return next;
}

/**
 * Set one end of the range on `axis`; `value` undefined leaves that end open. If the other
 * end would cross it, the other end is opened. A range with both ends open is removed.
 */
export function setAxisBound(
  filter: Filter,
  axis: AxisId,
  end: 'min' | 'max',
  value: number | undefined,
): Filter {
  const current = filter.axisRanges?.find((r) => r.axis === axis);
  const range: AxisRange = { axis, min: current?.min, max: current?.max, [end]: value };
  if (range.min !== undefined && range.max !== undefined && range.min > range.max) {
    range[end === 'min' ? 'max' : 'min'] = undefined;
  }
  const next = removeChip(filter, { kind: 'axis', value: axis });
  if (range.min === undefined && range.max === undefined) return next;
  const others = next.axisRanges ?? [];
  // Keep the order of AXIS_IDS so the URL and the chips stay stable.
  const axisRanges = [...others, JSON.parse(JSON.stringify(range)) as AxisRange].sort(
    (a, b) => AXIS_IDS.indexOf(a.axis) - AXIS_IDS.indexOf(b.axis),
  );
  return { ...next, axisRanges };
}

/** Add or remove one value of a list field (a toggle in the filter sheet). */
export function toggleValue(
  filter: Filter,
  field: 'sourceIds' | 'countries' | 'languages',
  value: string,
): Filter {
  const current = filter[field] ?? [];
  if (!current.includes(value)) return { ...filter, [field]: [...current, value] };
  return removeChip(filter, {
    kind: field === 'sourceIds' ? 'source' : field === 'countries' ? 'country' : 'language',
    value,
  });
}

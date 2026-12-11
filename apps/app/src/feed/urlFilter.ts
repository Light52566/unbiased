import {
  AXIS_IDS,
  AXIS_PARAM_PREFIX,
  BALANCE_PARAM_PREFIX,
  feedSearchParams,
  filterFromSearchParams,
  orderFromSearchParams,
  type AxisId,
  type FeedOrder,
  type FeedFilterSearchParams,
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

/** Params decoded together: a field the API would reject is dropped as a whole. */
const PARAM_GROUPS: (keyof FeedFilterSearchParams)[][] = [
  ['sourceIds'],
  ['countries'],
  ['languages'],
  ['from', 'to'],
  ['eventIds'],
  ['topics'],
  ...AXIS_IDS.map((axis) => [`${AXIS_PARAM_PREFIX}${axis}` as const]),
];

/**
 * The Filter in URL search params (the inverse of `filterToParams`), decoded by the same
 * `filterFromSearchParams` as GET /feed. A field the API would reject is dropped, so a
 * mistyped shared link still opens with the rest of its filter.
 */
export function filterFromParams(params: RouteParams): Filter {
  const filter: Filter = {};
  for (const group of PARAM_GROUPS) {
    const part: FeedFilterSearchParams = {};
    for (const key of group) {
      const value = params[key];
      part[key] = Array.isArray(value) ? value[0] : value;
    }
    const decoded = filterFromSearchParams(part, group);
    if (!decoded.success) continue;
    const { axisRanges, ...rest } = decoded.data;
    Object.assign(filter, rest);
    if (axisRanges) filter.axisRanges = [...(filter.axisRanges ?? []), ...axisRanges];
  }
  return filter;
}

/**
 * The feed order as route params (`sort`, `balance`, `balance.<axis>`); the default order
 * writes none.
 */
export const orderToParams = (order: FeedOrder): Record<string, string> =>
  Object.fromEntries(feedSearchParams({ order }));

/**
 * The feed order in URL search params, decoded by the same `orderFromSearchParams` as
 * GET /feed. A bad `balance` or `balance.<axis>` is dropped on its own (keeping `sort`);
 * a bad `sort` drops them all.
 */
export function orderFromParams(params: RouteParams): FeedOrder {
  const first = (value: RouteParams[string]) => (Array.isArray(value) ? value[0] : value);
  const sort = first(params.sort);
  const base = orderFromSearchParams({ sort });
  if (!base.success) return {};
  const order: FeedOrder = { ...base.data };
  const balance = orderFromSearchParams({ sort, balance: first(params.balance) });
  if (balance.success && balance.data.balance) order.balance = balance.data.balance;
  for (const axis of AXIS_IDS) {
    const key = `${BALANCE_PARAM_PREFIX}${axis}` as const;
    const decoded = orderFromSearchParams({ sort, [key]: first(params[key]) });
    const weights = decoded.success ? decoded.data.axisBalance?.[axis] : undefined;
    if (weights) order.axisBalance = { ...order.axisBalance, [axis]: weights };
  }
  return order;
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
  field: (typeof LISTS)[keyof typeof LISTS],
  value: string,
): Filter {
  const current = filter[field] ?? [];
  if (!current.includes(value)) return { ...filter, [field]: [...current, value] };
  const kind = (Object.keys(LISTS) as (keyof typeof LISTS)[]).find((k) => LISTS[k] === field)!;
  return removeChip(filter, { kind, value });
}

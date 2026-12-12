import {
  DEFAULT_BALANCE_WEIGHTS,
  FeedOrderSchema,
  type AxisId,
  type FeedOrder,
} from '@unbiased/shared';

/** Balance targets offered (weights over left, centre and right); `even` is the API default. */
export const BALANCE_PRESETS = [
  ['even', 'filters.balanceEven', [1, 1, 1]],
  ['centre', 'filters.balanceCentre', [1, 2, 1]],
  ['edges', 'filters.balanceEdges', [2, 1, 2]],
] as const;
export type BalancePreset = (typeof BALANCE_PRESETS)[number];

/** The preset with exactly these weights, or undefined for a target from elsewhere. */
export const presetWithWeights = (weights: readonly number[]): BalancePreset | undefined =>
  BALANCE_PRESETS.find(([, , w]) => w.join(',') === weights.join(','));

/** The preset `order` asks for on every axis, or undefined for a target from elsewhere. */
export const presetOf = (order: FeedOrder) =>
  presetWithWeights(order.balance ?? DEFAULT_BALANCE_WEIGHTS);

/**
 * The balanced order for a preset. A preset sets the target for every axis that has none of
 * its own: per-axis targets already in `order` are kept, since they override it anyway. The
 * default target is left out so the URL stays short.
 */
export function balancedOrder(weights: readonly number[], order: FeedOrder = {}): FeedOrder {
  const next: FeedOrder = { sort: 'balanced' };
  if (weights.join(',') !== DEFAULT_BALANCE_WEIGHTS.join(',')) next.balance = [...weights];
  if (order.sort === 'balanced' && order.axisBalance && Object.keys(order.axisBalance).length > 0) {
    next.axisBalance = order.axisBalance;
  }
  return next;
}

/**
 * `order` with the target of `axis` set to `weights`, or cleared (the axis then follows the
 * order's own target) when `weights` is undefined. Only a balanced order takes per-axis
 * targets; any other order, or invalid weights, comes back unchanged.
 */
export function withAxisBalance(
  order: FeedOrder,
  axis: AxisId,
  weights: readonly number[] | undefined,
): FeedOrder {
  if (order.sort !== 'balanced') return order;
  const axisBalance = { ...order.axisBalance };
  if (weights) axisBalance[axis] = [...weights];
  else delete axisBalance[axis];
  const next: FeedOrder = { ...order };
  delete next.axisBalance;
  if (Object.keys(axisBalance).length > 0) next.axisBalance = axisBalance;
  const parsed = FeedOrderSchema.safeParse(next);
  return parsed.success ? parsed.data : order;
}

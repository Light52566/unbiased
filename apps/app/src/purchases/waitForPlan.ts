import type { PlanId } from '@unbiased/shared';

/**
 * Waits between asking the API for the plan after a purchase or restore, about 30 s in all:
 * the API hears about it from RevenueCat's webhook a moment after the store answers.
 */
export const PLAN_POLL_DELAYS_MS = [1000, 2000, 3000, 4000, 5000, 7000, 8000];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Asks for the reader's plan after each delay until it is `target`. True once it is, false if
 * it still isn't after the last try. A failed request just counts as "not yet".
 */
export async function waitForPlan(
  fetchPlan: () => Promise<PlanId>,
  target: PlanId,
  delaysMs: readonly number[] = PLAN_POLL_DELAYS_MS,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<boolean> {
  for (const delay of delaysMs) {
    await wait(delay);
    try {
      if ((await fetchPlan()) === target) return true;
    } catch {
      // Try again after the next delay.
    }
  }
  return false;
}

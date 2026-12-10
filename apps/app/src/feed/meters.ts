import type { Axis, FeedAxisScore } from '@unbiased/shared';
import type { StoryCardMeter } from '@unbiased/ui';

/** True when at least one item on the loaded pages has a score, so the axes are worth loading. */
export function anyScored(items: readonly { scores: readonly FeedAxisScore[] }[]): boolean {
  return items.some((item) => item.scores.some((s) => s.score !== null));
}

/**
 * A feed card's meters: the global score on every axis that has one, in the order the API sends
 * them. Axes this app does not know (absent from GET /axes) are skipped.
 */
export function feedMeters(
  scores: readonly FeedAxisScore[],
  axes: readonly Axis[],
): StoryCardMeter[] {
  return scores.flatMap((s) => {
    const axis = axes.find((a) => a.id === s.axis);
    if (!axis || s.score === null) return [];
    const band = s.low !== null && s.high !== null ? { low: s.low, high: s.high } : undefined;
    return [{ axis, value: s.score, band, calibrated: s.calibrated === true }];
  });
}

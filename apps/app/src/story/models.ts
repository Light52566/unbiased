import type { AxisId, ModelScore, ScoreBasis } from '@unbiased/shared';

/**
 * Which kind of model the shown scores rest on, for the "scored by" note (#696):
 * `classifier` when any of them does (the LLM has not scored the story yet), else `llm`
 * when any does, else null (older blends, the prior alone or no score).
 */
export function scoredBy(
  scores: readonly { axis: AxisId; score: number | null; basis?: ScoreBasis | null }[],
  axes: readonly AxisId[],
): 'llm' | 'classifier' | null {
  const shown = scores.filter((s) => s.score !== null && axes.includes(s.axis));
  if (shown.some((s) => s.basis === 'classifier')) return 'classifier';
  if (shown.some((s) => s.basis === 'llm')) return 'llm';
  return null;
}

const MODEL_NAMES: Record<string, string> = {
  'llm-rubric': 'Claude',
  'gemini-rubric': 'Gemini',
  'clf-berturk': 'BERTurk',
  'clf-xlmr': 'XLM-R',
};

/** A model's display name from its scorer version, e.g. "clf-berturk@1.0.0+…" -> "BERTurk". */
export function modelName(scorerVersion: string): string {
  const family = scorerVersion.split('@')[0] ?? scorerVersion;
  return MODEL_NAMES[family] ?? family.replace(/^clf-/, '');
}

/** A score with its sign and two decimals, e.g. "+0.24" or "−0.40". */
export function formatScore(score: number): string {
  const fixed = Math.abs(score).toFixed(2);
  return score < 0 && fixed !== '0.00' ? `−${fixed}` : `+${fixed}`;
}

/** One line per model, LLMs first, e.g. "Claude (LLM) −0.40". */
export function modelLines(
  models: readonly ModelScore[],
  kindLabel: (kind: ModelScore['kind']) => string,
): string[] {
  return models.map(
    (m) => `${modelName(m.scorerVersion)} (${kindLabel(m.kind)}) ${formatScore(m.score)}`,
  );
}

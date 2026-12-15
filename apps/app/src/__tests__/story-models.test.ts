import { formatScore, modelLines, modelName, scoredBy } from '@/story/models';

describe('story model helpers', () => {
  it('says BERT scored the shown axes when any rests on a classifier', () => {
    const scores = [
      { axis: 'economic' as const, score: 0.2, basis: 'llm' as const },
      { axis: 'government_alignment' as const, score: 0.3, basis: 'classifier' as const },
      { axis: 'social' as const, score: null, basis: null },
    ];
    expect(scoredBy(scores, ['economic', 'government_alignment'])).toBe('classifier');
    expect(scoredBy(scores, ['economic'])).toBe('llm');
    expect(scoredBy(scores, ['social'])).toBeNull();
    expect(scoredBy([{ axis: 'economic', score: 0.1 }], ['economic'])).toBeNull();
  });

  it('names models and formats scores with a sign', () => {
    expect(modelName('clf-berturk@1.0.0+abc')).toBe('BERTurk');
    expect(modelName('gemini-rubric@1.0.0+abc')).toBe('Gemini');
    expect(modelName('clf-mbert@1.0.0+abc')).toBe('mbert');
    expect([formatScore(-0.404), formatScore(0.2), formatScore(-0.001)]).toEqual([
      '−0.40',
      '+0.20',
      '+0.00',
    ]);
    expect(
      modelLines(
        [{ kind: 'classifier', scorerVersion: 'clf-xlmr@1.0.0+a', score: 0.5, confidence: 0.4 }],
        (kind) => kind.toUpperCase(),
      ),
    ).toEqual(['XLM-R (CLASSIFIER) +0.50']);
  });
});

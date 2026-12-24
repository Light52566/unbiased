import type { ArticleAxisScore, Axis, RelativeScore } from '@unbiased/shared';
import { BiasMeter, localize, toggleA11y } from '@unbiased/ui';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { selectedAxes } from '@/axes/prefs';
import { useAxes, useAxisPrefs } from '@/axes/useAxisPrefs';
import { modelLines } from '@/story/models';
import { availableScales, hasScores, meterData, type Scale, selectedScores } from '@/story/scores';
import { useTheme } from '@/theme/useTheme';

/**
 * The story's bias: a meter per axis the reader picked, on the global scale or relative to
 * the event, the reader's feed or the outlet, or a note when the story is not scored yet, or
 * is on a topic that is never scored (`unscoredTopic`, e.g. sports, #846).
 */
export function StoryScores({
  scores,
  unscoredTopic,
}: {
  scores: readonly ArticleAxisScore[];
  unscoredTopic?: string | null;
}) {
  const { t } = useTranslation();
  const { colors, spacing, fontSize } = useTheme();
  return (
    <View testID="story-scores" style={{ gap: spacing.md }}>
      <Text
        accessibilityRole="header"
        style={{ color: colors.text, fontSize: fontSize.lg, fontWeight: '600' }}
      >
        {t('story.scores.title')}
      </Text>
      {hasScores(scores) ? (
        <Meters scores={scores} />
      ) : (
        <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
          {unscoredTopic
            ? t(`story.scores.unscoredTopic.${unscoredTopic}`, {
                defaultValue: t('story.scores.unscoredTopic.other'),
              })
            : t('story.scores.empty')}
        </Text>
      )}
    </View>
  );
}

/**
 * Scale toggle and meters. Mounted only once there is a score, so the axes load only then.
 * Relative scales are offered only when the API has peers for them.
 */
function Meters({ scores }: { scores: readonly ArticleAxisScore[] }) {
  const { t, i18n } = useTranslation();
  const { colors, spacing, fontSize, radius } = useTheme();
  const axes = useAxes();
  const { loaded, prefs } = useAxisPrefs();
  const [scale, setScale] = useState<Scale>('global');

  const muted = (text: string) => (
    <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>{text}</Text>
  );
  const shown = selectedScores(scores, selectedAxes(prefs));
  const scales = availableScales(shown);
  const active = scales.includes(scale) ? scale : 'global';

  if (!loaded || !axes.data) return null;
  if (shown.length === 0) return muted(t('story.scores.noAxes'));

  const meterColors = {
    track: colors.surface,
    band: colors.border,
    marker: colors.primary,
    text: colors.text,
    textMuted: colors.textMuted,
    border: colors.border,
  };
  const byId = new Map<string, Axis>(axes.data.map((a) => [a.id, a]));
  const describe = (axis: Axis, relative: RelativeScore) => {
    const pole = relative.label.endsWith('lower') ? axis.negativePole : axis.positivePole;
    return t(`story.scores.labels.${relative.label}`, {
      pole: localize(pole, i18n.language),
      count: relative.peerCount,
    });
  };

  return (
    <>
      {scales.length > 1 ? (
        <View
          accessibilityRole="radiogroup"
          accessibilityLabel={t('story.scores.scale')}
          style={[styles.row, { gap: spacing.xs }]}
        >
          {scales.map((option) => {
            const selected = option === active;
            return (
              <Pressable
                key={option}
                {...toggleA11y('radio', selected)}
                onPress={() => setScale(option)}
                style={[
                  styles.option,
                  { borderColor: colors.border, borderRadius: radius.sm },
                  selected ? { backgroundColor: colors.surface } : null,
                ]}
              >
                <Text
                  style={{
                    color: selected ? colors.text : colors.textMuted,
                    fontSize: fontSize.sm,
                  }}
                >
                  {t(`story.scores.scales.${option}`)}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
      {shown.map((score) => {
        const axis = byId.get(score.axis);
        if (!axis) return null;
        const meter = meterData(score, active);
        if (!meter) {
          return (
            <View key={score.axis} style={{ gap: spacing.xs }}>
              <Text style={{ color: colors.text, fontSize: fontSize.md, fontWeight: '600' }}>
                {localize(axis.name, i18n.language)}
              </Text>
              {muted(t(score.score === null ? 'story.scores.noScore' : 'story.scores.noPeers'))}
              <Evidence score={score} axisName={localize(axis.name, i18n.language)} />
            </View>
          );
        }
        return (
          <View key={score.axis} style={{ gap: spacing.xs }}>
            <BiasMeter
              axis={axis}
              value={meter.value}
              band={meter.band}
              calibrated={meter.calibrated}
              locale={i18n.language}
              colors={meterColors}
            />
            {meter.relative ? muted(describe(axis, meter.relative)) : null}
            <ScoredBy score={score} />
            <Evidence score={score} axisName={localize(axis.name, i18n.language)} />
          </View>
        );
      })}
      {shown.some((s) => s.score !== null && s.calibrated !== true)
        ? muted(t('story.scores.uncalibratedNote'))
        : null}
    </>
  );
}

/**
 * Which kind of model the shown score rests on, and each model's own score (#696): the LLM's
 * when it has scored the story, else a trained classifier's (BERT) standing in.
 */
function ScoredBy({ score }: { score: ArticleAxisScore }) {
  const { t } = useTranslation();
  const { colors, fontSize } = useTheme();
  const basis = score.basis === 'llm' || score.basis === 'classifier' ? score.basis : null;
  const lines = modelLines(score.models ?? [], (kind) => t(`story.scores.kinds.${kind}`));
  if (!basis && lines.length === 0) return null;
  const style = { color: colors.textMuted, fontSize: fontSize.sm };
  return (
    <View testID={`scored-by-${score.axis}`}>
      {basis ? <Text style={style}>{t(`story.scores.scoredBy.${basis}`)}</Text> : null}
      {lines.length > 0 ? (
        <Text style={style}>{t('story.scores.models', { list: lines.join(' · ') })}</Text>
      ) : null}
    </View>
  );
}

/**
 * The quotes the axis score rests on. Shows the stored `quote` text: the offsets count Python
 * code points, which do not match JavaScript string indices for every script (#425).
 */
function Evidence({ score, axisName }: { score: ArticleAxisScore; axisName: string }) {
  const { t } = useTranslation();
  const { colors, spacing, fontSize } = useTheme();
  if (score.evidence.length === 0) return null;
  return (
    <View
      testID={`evidence-${score.axis}`}
      accessibilityLabel={t('story.scores.evidence', { axis: axisName })}
      style={{ gap: spacing.xs }}
    >
      <Text style={{ color: colors.textMuted, fontSize: fontSize.sm, fontWeight: '600' }}>
        {t('story.scores.evidence', { axis: axisName })}
      </Text>
      {score.evidence.map((span) => (
        <Text
          key={`${span.start}-${span.end}`}
          style={[
            styles.quote,
            { color: colors.text, borderColor: colors.border, fontSize: fontSize.sm },
          ]}
        >
          {t('story.scores.quote', { quote: span.quote })}
        </Text>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  quote: { borderLeftWidth: 2, fontStyle: 'italic', paddingLeft: 8 },
  row: { flexDirection: 'row', flexWrap: 'wrap' },
  option: { borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 10, paddingVertical: 4 },
});

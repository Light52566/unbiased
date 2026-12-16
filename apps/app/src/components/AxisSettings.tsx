import { AxisPicker } from '@unbiased/ui';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';

import { biasDisplay, selectedAxes, withBiasDisplay, withSelectedAxes } from '@/axes/prefs';
import { updateAxisPrefs, useAxes, useAxisPrefs } from '@/axes/useAxisPrefs';
import { useTheme } from '@/theme/useTheme';

/** Settings section where the reader picks which bias axes story cards show, and how. */
export function AxisSettings() {
  const { t, i18n } = useTranslation();
  const { colors, spacing, fontSize, radius } = useTheme();
  const axes = useAxes();
  const { loaded, prefs } = useAxisPrefs();

  let body;
  if (axes.data && loaded) {
    const display = biasDisplay(prefs);
    body = (
      <View style={{ gap: spacing.md }}>
        <AxisPicker
          axes={axes.data}
          selected={selectedAxes(prefs)}
          onChange={(next) => updateAxisPrefs((p) => withSelectedAxes(p, next))}
          locale={i18n.language}
          colors={colors}
        />
        <View style={{ gap: spacing.xs }}>
          <Text style={{ color: colors.text, fontSize: fontSize.md }}>
            {t('axes.display.title')}
          </Text>
          <View
            accessibilityRole="radiogroup"
            accessibilityLabel={t('axes.display.title')}
            style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs }}
          >
            {(['meters', 'tags'] as const).map((option) => {
              const selected = option === display;
              return (
                <Pressable
                  key={option}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: selected }}
                  aria-checked={selected}
                  onPress={() => updateAxisPrefs((p) => withBiasDisplay(p, option))}
                  style={{
                    borderWidth: 1,
                    borderRadius: radius.sm,
                    borderColor: selected ? colors.primary : colors.border,
                    backgroundColor: selected ? colors.surface : 'transparent',
                    paddingHorizontal: spacing.md,
                    paddingVertical: spacing.xs,
                  }}
                >
                  <Text
                    style={{
                      color: selected ? colors.text : colors.textMuted,
                      fontSize: fontSize.sm,
                    }}
                  >
                    {t(`axes.display.${option}`)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      </View>
    );
  } else if (axes.isError) {
    body = (
      <View style={{ gap: spacing.sm, alignItems: 'flex-start' }}>
        <Text style={{ color: colors.textMuted, fontSize: fontSize.md }}>{t('axes.error')}</Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => void axes.refetch()}
          style={{
            padding: spacing.sm,
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: colors.primary,
          }}
        >
          <Text style={{ color: colors.primary, fontSize: fontSize.md }}>{t('axes.retry')}</Text>
        </Pressable>
      </View>
    );
  } else {
    body = <ActivityIndicator accessibilityLabel={t('axes.loading')} color={colors.primary} />;
  }

  return (
    <View style={{ marginTop: spacing.lg }}>
      <Text
        accessibilityRole="header"
        style={{ color: colors.text, fontSize: fontSize.lg, marginBottom: spacing.xs }}
      >
        {t('axes.title')}
      </Text>
      <Text style={{ color: colors.textMuted, fontSize: fontSize.sm, marginBottom: spacing.sm }}>
        {t('axes.intro')}
      </Text>
      {body}
    </View>
  );
}

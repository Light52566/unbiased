import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, Text, TextInput, View } from 'react-native';

import { setRegion } from '@/sources/prefs';
import { countryName, LAUNCH_REGIONS, RegionSchema, type Region } from '@/sources/region';
import { useRegion } from '@/sources/useSources';
import { updateSourcePrefs } from '@/sources/useSourcePrefs';
import { useTheme } from '@/theme/useTheme';

/** "United States", "European Union", "Türkiye"… in the UI language. */
export function useRegionName() {
  const { t, i18n } = useTranslation();
  return (region: Region) =>
    region === 'EU' ? t('region.eu') : countryName(region, i18n.language);
}

const save = (region: Region) => updateSourcePrefs((p) => setRegion(p, region));

/** The launch regions plus "another country" with a code field; a choice is saved at once. */
export function RegionPicker() {
  const { t } = useTranslation();
  const { colors, spacing, fontSize, radius } = useTheme();
  const { region } = useRegion();
  const name = useRegionName();
  const [other, setOther] = useState(!LAUNCH_REGIONS.includes(region));
  const [code, setCode] = useState(other ? region : '');

  const option = (label: string, checked: boolean, onPress: () => void) => (
    <Pressable
      key={label}
      accessibilityRole="radio"
      accessibilityState={{ checked }}
      aria-checked={checked}
      accessibilityLabel={label}
      onPress={onPress}
      style={{
        padding: spacing.md,
        marginBottom: spacing.xs,
        borderRadius: radius.md,
        borderWidth: 1,
        borderColor: checked ? colors.primary : colors.border,
        backgroundColor: colors.surface,
      }}
    >
      <Text style={{ color: checked ? colors.primary : colors.text, fontSize: fontSize.md }}>
        {label}
      </Text>
    </Pressable>
  );

  const onCode = (text: string) => {
    setCode(text);
    const next = text.trim().toUpperCase();
    if (RegionSchema.safeParse(next).success) save(next);
  };

  return (
    <View accessibilityRole="radiogroup">
      {LAUNCH_REGIONS.map((r) =>
        option(name(r), !other && r === region, () => {
          setOther(false);
          save(r);
        }),
      )}
      {option(t('region.other'), other, () => setOther(true))}
      {other ? (
        <View style={{ gap: spacing.xs }}>
          <TextInput
            accessibilityLabel={t('region.countryLabel')}
            placeholder={t('region.countryPlaceholder')}
            placeholderTextColor={colors.textMuted}
            value={code}
            onChangeText={onCode}
            autoCapitalize="characters"
            autoCorrect={false}
            maxLength={2}
            style={{
              borderWidth: 1,
              borderRadius: radius.md,
              borderColor: colors.border,
              color: colors.text,
              padding: spacing.sm,
              fontSize: fontSize.md,
            }}
          />
          {LAUNCH_REGIONS.includes(region) ? null : (
            <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>{name(region)}</Text>
          )}
        </View>
      ) : null}
    </View>
  );
}

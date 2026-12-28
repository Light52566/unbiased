import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Switch, Text, View } from 'react-native';

import { switchColors } from '@/theme/switchColors';
import { useTheme } from '@/theme/useTheme';
import { onUsageConsentChange, setUsageConsent, usageConsent } from '@/usage/events';

/**
 * Settings row: change the answer to the usage-events question (#920). Off unless the reader
 * said yes; turning it off stops sending and erases the id kept for these events. Separate
 * from "Count this device in usage figures" (UsageCountSetting).
 */
export function UsageEventsSetting() {
  const { t } = useTranslation();
  const theme = useTheme();
  const { colors, spacing, fontSize } = theme;
  const [shared, setShared] = useState<boolean | null>(null);

  useEffect(() => {
    let active = true;
    void usageConsent().then((value) => active && setShared(value === 'yes'));
    // The first-run question can be answered while Settings is open.
    const unsubscribe = onUsageConsentChange((value) => setShared(value === 'yes'));
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  return (
    <View style={{ marginTop: spacing.lg }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
        <Text style={{ flex: 1, color: colors.text, fontSize: fontSize.md }}>
          {t('usageEvents.setting')}
        </Text>
        <Switch
          {...switchColors(theme)}
          accessibilityLabel={t('usageEvents.setting')}
          value={shared ?? false}
          disabled={shared === null}
          onValueChange={(value) => {
            setShared(value);
            void setUsageConsent(value);
          }}
        />
      </View>
      <Text style={{ color: colors.textMuted, fontSize: fontSize.sm, marginTop: spacing.xs }}>
        {t('usageEvents.settingHint')}
      </Text>
    </View>
  );
}

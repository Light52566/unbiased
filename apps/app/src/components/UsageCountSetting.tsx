import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Switch, Text, View } from 'react-native';

import { deviceCounted, setDeviceCounted } from '@/api/clientId';
import { switchColors } from '@/theme/switchColors';
import { useTheme } from '@/theme/useTheme';

/**
 * Settings row: count this device in the anonymous active-user figures or not. On by
 * default (first-party, aggregate audience measurement); off erases the install id.
 */
export function UsageCountSetting() {
  const { t } = useTranslation();
  const theme = useTheme();
  const { colors, spacing, fontSize } = theme;
  const [counted, setCounted] = useState<boolean | null>(null);

  useEffect(() => {
    let active = true;
    void deviceCounted().then((value) => active && setCounted(value));
    return () => {
      active = false;
    };
  }, []);

  return (
    <View style={{ marginTop: spacing.lg }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
        <Text style={{ flex: 1, color: colors.text, fontSize: fontSize.md }}>
          {t('privacy.countDevice')}
        </Text>
        <Switch
          {...switchColors(theme)}
          accessibilityLabel={t('privacy.countDevice')}
          value={counted ?? true}
          disabled={counted === null}
          onValueChange={(value) => {
            setCounted(value);
            void setDeviceCounted(value);
          }}
        />
      </View>
      <Text style={{ color: colors.textMuted, fontSize: fontSize.sm, marginTop: spacing.xs }}>
        {t('privacy.countDeviceHint')}
      </Text>
    </View>
  );
}

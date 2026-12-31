import { Link } from 'expo-router';
import { useTranslation } from 'react-i18next';

import { useTheme } from '@/theme/useTheme';

/** "Compare plans": opens /plans on top, so going back returns to the screen it was on. */
export function PlansLink() {
  const { t } = useTranslation();
  const { colors, fontSize } = useTheme();
  return (
    <Link
      href="/plans"
      accessibilityRole="link"
      style={{ color: colors.primary, fontSize: fontSize.md }}
    >
      {t('plans.link')}
    </Link>
  );
}

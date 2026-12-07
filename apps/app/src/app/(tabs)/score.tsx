import { useTranslation } from 'react-i18next';

import { PlaceholderScreen } from '@/components/PlaceholderScreen';

export default function ScoreScreen() {
  const { t } = useTranslation();
  return <PlaceholderScreen title={t('tabs.score')} message={t('placeholder.score')} />;
}

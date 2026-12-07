import { useTranslation } from 'react-i18next';

import { PlaceholderScreen } from '@/components/PlaceholderScreen';

export default function SavedScreen() {
  const { t } = useTranslation();
  return <PlaceholderScreen title={t('tabs.saved')} message={t('placeholder.saved')} />;
}

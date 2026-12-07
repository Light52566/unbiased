import { useTranslation } from 'react-i18next';

import { PlaceholderScreen } from '@/components/PlaceholderScreen';

export default function FeedScreen() {
  const { t } = useTranslation();
  return <PlaceholderScreen title={t('tabs.feed')} message={t('placeholder.feed')} />;
}

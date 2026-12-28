import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';

import { useDocumentTitle } from '@/a11y/useDocumentTitle';
import { Intro } from '@/components/Intro';
import { writeIntroSeen } from '@/intro/storage';

/** The introduction to bias scores, reopened from Settings. */
export default function IntroScreen() {
  const { t } = useTranslation();
  useDocumentTitle(t('intro.title'));
  const router = useRouter();

  return (
    <Intro
      onClose={() => {
        void writeIntroSeen();
        if (router.canGoBack()) router.back();
        else router.replace('/settings');
      }}
    />
  );
}

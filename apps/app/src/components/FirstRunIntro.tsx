import { usePathname } from 'expo-router';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Modal, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useDialogA11y } from '@/a11y/dialogA11y';
import { useDialogFocus } from '@/a11y/useDialogFocus';
import { Intro } from '@/components/Intro';
import { UsageConsent } from '@/components/UsageConsent';
import { readIntroSeen, writeIntroSeen } from '@/intro/storage';
import { useTheme } from '@/theme/useTheme';
import { setUsageConsent, shouldAskUsageConsent } from '@/usage/events';

type Step = 'none' | 'intro' | 'consent';

/**
 * Opens the introduction to bias scores over whatever screen the app starts on, once per
 * install. Skipping or finishing records it, so it never opens by itself again; Settings
 * links to /intro to read it again. Then, once the intro is out of the way, asks once
 * whether the app may send usage events (#920); never in demo mode. Renders nothing until
 * the flags have been read, so the server-rendered web page and its first client render match.
 */
export function FirstRunIntro() {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const pathname = usePathname();
  const [step, setStep] = useState<Step>('none');
  const { dialogRef } = useDialogFocus(step !== 'none');
  const dialog = useDialogA11y(
    step !== 'none' && pathname !== '/intro',
    t(step === 'consent' ? 'usageEvents.dialogLabel' : 'intro.dialogLabel'),
  );

  useEffect(() => {
    let live = true;
    void (async () => {
      const seen = await readIntroSeen();
      if (!seen) {
        if (live) setStep('intro');
        return;
      }
      if ((await shouldAskUsageConsent()) && live) setStep('consent');
    })();
    return () => {
      live = false;
    };
  }, []);

  // Someone who opened /intro directly is already reading it; that screen records it, and
  // the usage question waits for the next start.
  const onIntroRoute = pathname === '/intro';
  useEffect(() => {
    if (onIntroRoute) setStep((current) => (current === 'intro' ? 'none' : current));
  }, [onIntroRoute]);

  const closeIntro = () => {
    setStep('none');
    void writeIntroSeen();
    void shouldAskUsageConsent().then((ask) => ask && setStep('consent'));
  };

  const answer = (yes: boolean) => {
    setStep('none');
    void setUsageConsent(yes);
  };

  if (step === 'none' || onIntroRoute) return null;

  return (
    <Modal
      visible
      animationType="fade"
      // Back on Android closes the intro; the usage question needs a real answer.
      onRequestClose={step === 'intro' ? closeIntro : () => {}}
      {...dialog.modal}
    >
      <View
        ref={dialogRef}
        {...dialog.content}
        testID="first-run"
        // The modal covers the whole screen with no header: keep the text clear of the
        // status bar and the home indicator, also while scrolling.
        style={[
          styles.fill,
          {
            backgroundColor: colors.background,
            paddingTop: insets.top,
            paddingBottom: insets.bottom,
          },
        ]}
      >
        {step === 'intro' ? <Intro onClose={closeIntro} /> : <UsageConsent onAnswer={answer} />}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
});

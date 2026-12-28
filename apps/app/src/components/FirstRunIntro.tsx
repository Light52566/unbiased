import { usePathname } from 'expo-router';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Modal, StyleSheet, View } from 'react-native';

import { useDialogFocus } from '@/a11y/useDialogFocus';
import { Intro } from '@/components/Intro';
import { readIntroSeen, writeIntroSeen } from '@/intro/storage';

/**
 * Opens the introduction to bias scores over whatever screen the app starts on, once per
 * install. Skipping or finishing records it, so it never opens by itself again; Settings
 * links to /intro to read it again. Renders nothing until the flag has been read, so the
 * server-rendered web page and its first client render match.
 */
export function FirstRunIntro() {
  const { t } = useTranslation();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const { dialogRef } = useDialogFocus(open);

  useEffect(() => {
    let live = true;
    void readIntroSeen().then((seen) => {
      if (live && !seen) setOpen(true);
    });
    return () => {
      live = false;
    };
  }, []);

  // Someone who opened /intro directly is already reading it; that screen records it.
  const onIntroRoute = pathname === '/intro';
  useEffect(() => {
    if (onIntroRoute) setOpen(false);
  }, [onIntroRoute]);

  const close = () => {
    setOpen(false);
    void writeIntroSeen();
  };

  if (!open || onIntroRoute) return null;

  return (
    <Modal visible animationType="fade" onRequestClose={close}>
      <View
        ref={dialogRef}
        accessibilityViewIsModal
        aria-modal
        role="dialog"
        aria-label={t('intro.dialogLabel')}
        style={styles.fill}
      >
        <Intro onClose={close} />
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
});

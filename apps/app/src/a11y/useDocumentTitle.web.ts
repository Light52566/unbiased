import { useFocusEffect } from 'expo-router';
import { useCallback } from 'react';

import { documentTitle } from './documentTitle';

/**
 * Sets `document.title` while the screen has focus. Expo Router does not, and an empty
 * `<title>` fails axe's `document-title` rule. Tabs stay mounted, so this runs on focus,
 * not on mount.
 */
export function useDocumentTitle(title: string | undefined): void {
  useFocusEffect(
    useCallback(() => {
      document.title = documentTitle(title);
    }, [title]),
  );
}

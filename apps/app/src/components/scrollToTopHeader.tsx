/**
 * Header options that scroll the open screen to its top when the bar is tapped. Web only:
 * iOS does this itself from the status bar, and Android has no such gesture.
 * This file must stay .tsx: Metro would pick a .ts file over scrollToTopHeader.web.tsx.
 */
export const scrollToTopHeader = {};

/** Web only; see scrollToTopHeader.web.tsx. */
export function scrollToTop(): void {}

/**
 * Sets the browser tab title on web (see `useDocumentTitle.web.ts`). Native apps have no
 * document title; screen readers there use the navigation header.
 */
export function useDocumentTitle(_title: string | undefined): void {}

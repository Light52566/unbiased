# Accessibility

Unbiased aims for WCAG 2.2 AA on iOS, Android and web. This page records automated audits
and what was fixed. The manual VoiceOver / TalkBack / large-text checklist is tracked in #62.

## How to audit the web app

1. `pnpm --filter app web` and open every screen: Feed, Events, Score, Saved, a story, an
   event, Settings, News sources, Sign in, Admin.
2. Run axe DevTools (or `@axe-core/cli`) on each, at phone width (390 px), in light and in
   dark mode (switch the OS or browser colour scheme).
3. Record critical and serious findings below with the date, and open an issue for each.

## Audit 2026-12-15 (#674)

Every web screen, light and dark, phone width.

| Impact   | Rule                 | Where                                                                                                     | Cause                                                                                                                | Fix                                                                                                                                             |
| -------- | -------------------- | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Critical | `aria-required-attr` | Save toggle on feed cards, language, region, source lists, story scale, axis pickers, feed filters, admin | React Native Web 0.21 ignores `accessibilityState.checked`, so unchecked checkboxes and radios had no `aria-checked` | Every checkbox and radio also passes `aria-checked`. Guarded by `apps/app/src/__tests__/a11y-toggles.web.test.tsx`                              |
| Serious  | `color-contrast`     | Inactive tab labels                                                                                       | `tabInactive` was 3.5:1 (light) and 3.8:1 (dark) on the tab bar                                                      | `tabInactive` now equals `textMuted`: about 5.5:1 light, 7.4:1 dark. `theme-contrast.test.ts` checks every text colour against both backgrounds |
| Serious  | `document-title`     | Every screen but the story page                                                                           | Expo Router does not set `document.title` on web                                                                     | `useDocumentTitle` sets "Screen · Unbiased" when a screen gets focus (web only)                                                                 |

Moderate and minor findings were out of scope for this pass.

Re-audit after the fix: covered by the unit and web tests above; a browser axe run on the
deployed web app should confirm zero critical and serious findings before #674 closes.

## Rules for new UI

- A `checkbox`, `radio` or `switch` role needs `aria-checked` as well as
  `accessibilityState`; native reads the latter, web only the former. Spread
  `toggleA11y(role, checked)` from `@unbiased/ui` to set all three; the
  `unbiased-a11y/require-toggle-helper` lint rule rejects a toggle role written inline.
- Text colours come from theme tokens; add any new token to `theme-contrast.test.ts`.
- Every screen calls `useDocumentTitle` with its translated title.

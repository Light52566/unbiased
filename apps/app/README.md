# app

The Unbiased client: one Expo (SDK 58) codebase for iOS, Android and web, routed with Expo Router.

## Run

```sh
pnpm install
pnpm --filter app start     # then press w (web), i (iOS simulator) or a (Android emulator)
```

## Scripts

| Script      | What it does                                                |
| ----------- | ----------------------------------------------------------- |
| `start`     | Expo dev server (also generates typed routes)               |
| `test`      | Jest (`jest-expo`) + React Native Testing Library           |
| `lint`      | ESLint + Prettier                                           |
| `typecheck` | `tsc --noEmit`                                              |
| `build`     | Static web export to `dist/` (same as the web Docker image) |

## EAS (builds and updates)

The app is linked to the Expo project `light52566/unbiased` (`expo.extra.eas.projectId`
in `app.json`). `eas.json` has three build profiles, each tied to the update channel of
the same name:

| Profile       | Channel       | Used by                                                       |
| ------------- | ------------- | ------------------------------------------------------------- |
| `development` | `development` | internal test builds                                          |
| `preview`     | `preview`     | internal builds for testers                                   |
| `production`  | `production`  | store builds (`release.yml`); OTA on merge to `main` (Deploy) |

Pull requests that touch the app publish an update to branch `pr-<number>` (App preview
workflow). `runtimeVersion` follows the app `version`, so bump `version` whenever native
code changes; otherwise OTA updates could reach builds that can't run them.

### First iOS build

`eas.json` holds the public values a store build needs (API address, Sentry DSN and environment,
the App Store Connect app id). The signing certificate can only be made in an interactive run, so
the owner does this once, on any computer with Node:

```sh
npx eas-cli login
cd apps/app
npx eas-cli build --platform ios --profile production --auto-submit
```

Sign in with the Apple account when asked and accept what it offers to create (distribution
certificate, provisioning profile, App Store Connect API key). Expo keeps them, so later builds
come from the Release workflow. The build shows up in TestFlight once Apple has processed it.

`runtimeVersion` is the app `version` (1.1.0 at the time of writing; see `app.json`), so OTA
updates from the Deploy workflow reach only builds made with that same version. Older builds
(for example 1.0.0) keep the JavaScript they shipped with until they are rebuilt.

#### Keep `eas.json` in sync with the Deploy workflow

Store builds read their public values from the `production` profile in `eas.json`, but the
OTA updates that `deploy.yml` publishes to the same channel read them from GitHub repository
variables. Both must agree, or an update would point a build at a different API or Sentry
environment:

| `eas.json` (`build.production.env`) | Value in `eas.json`                 | `deploy.yml` source              |
| ----------------------------------- | ----------------------------------- | -------------------------------- |
| `EXPO_PUBLIC_API_URL`               | `https://beta.unbiasednews.app/api` | `${{ vars.PUBLIC_URL }}/api`     |
| `EXPO_PUBLIC_SENTRY_ENVIRONMENT`    | `beta`                              | `${{ vars.SENTRY_ENVIRONMENT }}` |

Before the first build, the owner checks under **Settings → Secrets and variables → Actions →
Variables** that `PUBLIC_URL` is `https://beta.unbiasednews.app` and `SENTRY_ENVIRONMENT` is
`beta`. When either changes, change `eas.json` (and `src/__tests__/eas-config.test.ts`) in the
same PR.

The icon, the Android layers and the splash image are in `assets/images/`.

## Layout

```
src/app/           routes (Expo Router); (tabs)/ holds Feed (/), Events, Score, Saved
src/api/           API client (from @unbiased/shared) and the TanStack Query client
src/feed/          feed filter and useFeed() (infinite query over GET /feed)
src/sources/       the reader's source choice (saved on the device) and GET/POST /sources hooks
src/components/    shared app components
src/theme/         light and dark design tokens, useTheme()
src/i18n/          UI strings (en, tr); never hard-code text in components
eslint-rules/      local ESLint rules (no-raw-jsx-text)
```

## Scrolling

On web the page itself scrolls, not a box inside it. Phone browsers only collapse their URL bar,
and Safari only scrolls up on a status bar tap, when it does. A screen's main scroll view or
list must therefore be `PageScrollView`, `PageFlatList` or `PageSectionList` from
`src/components/PageScroll`; in the apps these are the plain React Native ones. The CSS that
makes React Navigation's screens grow with their content is in `src/components/pageScrollCss.ts`.

## Languages

UI text lives in `src/i18n/<code>.json`, one file per language, read with
`react-i18next` (`const { t } = useTranslation(); t('tabs.feed')`).

- On start the app uses the first device language (from `expo-localization`) that has a
  resource file, and falls back to English.
- Readers can change the language in **Settings** (the last tab).
- ESLint (`unbiased/no-raw-jsx-text`) fails on text written directly in JSX, such as
  `<Text>Hello</Text>` or `<Text>{'Hello'}</Text>`. Text with no letters (numbers, `·`) is allowed.

### Adding a language

1. Copy `src/i18n/en.json` to `src/i18n/<code>.json`, where `<code>` is the ISO 639-1
   language code (for example `de.json`), and translate every value. Set `language.name`
   to the language's own name (`Deutsch`), as it is shown in the language picker.
2. Import it and add it to `resources` in `src/i18n/resources.ts`.

`tsc` fails if the new file misses a key, and the tests fail if a file in `src/i18n/` is
not registered.

Typed routes (`experiments.typedRoutes`) are generated into `.expo/types` by `expo start`.

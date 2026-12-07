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

## Layout

```
src/app/           routes (Expo Router); (tabs)/ holds Feed (/), Events, Score, Saved
src/components/    shared app components
src/theme/         light and dark design tokens, useTheme()
src/i18n/          UI strings (en, tr); never hard-code text in components
```

Typed routes (`experiments.typedRoutes`) are generated into `.expo/types` by `expo start`.

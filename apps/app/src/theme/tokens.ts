// The design tokens live in @unbiased/ui so the shared components use the same scale.
// Screens read them through useTheme(); this re-export keeps `@/theme/tokens` working.
export {
  type ColorScheme,
  fontSize,
  lineHeight,
  radius,
  spacing,
  type Theme,
  type ThemeColors,
  themes,
} from '@unbiased/ui';

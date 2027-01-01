import { QueryClientProvider } from '@tanstack/react-query';
import { DarkTheme, DefaultTheme, Stack, ThemeProvider } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useActivePing } from '@/api/activePing';
import { makeQueryClient } from '@/api/queryClient';
import { FirstRunIntro } from '@/components/FirstRunIntro';
import { useHomeBackOptions } from '@/components/HomeBack';
import { rootScreenLayout } from '@/components/ScreenMain';
import { scrollToTopHeader } from '@/components/scrollToTopHeader';
import { WebFooter } from '@/components/WebFooter';
import { useDeviceLocale } from '@/i18n';
import { useListSyncOnSignIn } from '@/lists/useLists';
import { buildMonitoringOptions, initMonitoring } from '@/monitoring';
import { usePurchasesIdentity } from '@/purchases/usePurchasesIdentity';
import { SettingsSync } from '@/settings/SettingsSync';
import { useTheme } from '@/theme/useTheme';

// Error tracking (Sentry), before anything renders. Off unless EXPO_PUBLIC_SENTRY_DSN is set.
initMonitoring(buildMonitoringOptions());

export default function RootLayout() {
  const [queryClient] = useState(makeQueryClient);
  const theme = useTheme();
  const { t } = useTranslation();
  useDeviceLocale();
  useListSyncOnSignIn();
  useActivePing();
  usePurchasesIdentity();
  // Any screen can be the first one (a shared story link), so every header needs
  // a way out when there is no history. Event pages override this to lead to Events.
  const backOptions = useHomeBackOptions('feed');
  const base = theme.scheme === 'dark' ? DarkTheme : DefaultTheme;
  const navTheme = {
    ...base,
    colors: {
      ...base.colors,
      primary: theme.colors.primary,
      background: theme.colors.background,
      card: theme.colors.surface,
      text: theme.colors.text,
      border: theme.colors.border,
    },
  };

  return (
    <QueryClientProvider client={queryClient}>
      <SettingsSync />
      <ThemeProvider value={navTheme}>
        <Stack
          screenOptions={{ headerShown: false, ...scrollToTopHeader, ...backOptions }}
          screenLayout={rootScreenLayout}
        >
          <Stack.Screen
            name="sources"
            options={{
              headerShown: true,
              title: t('sources.title'),
              // Without this iOS labels the back button with the route group, "(tabs)".
              headerBackButtonDisplayMode: 'minimal',
            }}
          />
          <Stack.Screen
            name="sign-in"
            options={{
              headerShown: true,
              title: t('auth.title'),
              headerBackButtonDisplayMode: 'minimal',
            }}
          />
          <Stack.Screen
            name="admin"
            options={{
              headerShown: true,
              title: t('admin.title'),
              headerBackButtonDisplayMode: 'minimal',
            }}
          />
          <Stack.Screen
            name="privacy"
            options={{
              headerShown: true,
              title: t('privacy.title'),
              headerBackButtonDisplayMode: 'minimal',
            }}
          />
          <Stack.Screen
            name="kvkk"
            options={{
              headerShown: true,
              title: t('privacy.kvkkTitle'),
              headerBackButtonDisplayMode: 'minimal',
            }}
          />
          <Stack.Screen
            name="terms"
            options={{
              headerShown: true,
              title: t('terms.title'),
              headerBackButtonDisplayMode: 'minimal',
            }}
          />
          <Stack.Screen
            name="plans"
            options={{
              headerShown: true,
              title: t('plans.title'),
              headerBackButtonDisplayMode: 'minimal',
            }}
          />
          <Stack.Screen
            name="intro"
            options={{
              headerShown: true,
              title: t('intro.title'),
              headerBackButtonDisplayMode: 'minimal',
            }}
          />
          <Stack.Screen
            name="story/[id]"
            options={{ headerShown: true, title: '', headerBackButtonDisplayMode: 'minimal' }}
          />
          <Stack.Screen
            name="event/[id]"
            options={{ headerShown: true, title: '', headerBackButtonDisplayMode: 'minimal' }}
          />
        </Stack>
        <WebFooter />
        <FirstRunIntro />
        <StatusBar style={theme.scheme === 'dark' ? 'light' : 'dark'} />
      </ThemeProvider>
    </QueryClientProvider>
  );
}

// Loads RevenueCat's SDK (react-native-purchases) only where it can work: an iOS or Android
// build with native code (not Expo Go) and a public SDK key for that platform. Everywhere
// else it returns null and the native module is never required. The web build uses
// sdk.web.ts, which never bundles it.
import Constants, { ExecutionEnvironment } from 'expo-constants';
import { Platform } from 'react-native';
// Types only: erased from the bundle, so this loads nothing.
import type * as RNPurchases from 'react-native-purchases';

export type PurchasesModule = typeof RNPurchases;

export interface PurchasesEnv {
  os: string;
  /** expo-constants' executionEnvironment: `storeClient` is Expo Go. */
  executionEnvironment?: string;
  iosKey?: string;
  androidKey?: string;
}

/** The public SDK key for this platform, or null where purchases can't work. */
export function purchasesKey(env: PurchasesEnv): string | null {
  if (env.executionEnvironment === ExecutionEnvironment.StoreClient) return null;
  const key = env.os === 'ios' ? env.iosKey : env.os === 'android' ? env.androidKey : undefined;
  return key?.trim() ? key.trim() : null;
}

function currentEnv(): PurchasesEnv {
  return {
    os: Platform.OS,
    executionEnvironment: Constants.executionEnvironment,
    // Written out in full so Expo inlines them at build time.
    iosKey: process.env.EXPO_PUBLIC_REVENUECAT_IOS_KEY,
    androidKey: process.env.EXPO_PUBLIC_REVENUECAT_ANDROID_KEY,
  };
}

/** The SDK and this platform's key, or null (no key, Expo Go): then nothing is loaded. */
export function loadPurchases(env: PurchasesEnv = currentEnv()): {
  sdk: PurchasesModule;
  apiKey: string;
} | null {
  const apiKey = purchasesKey(env);
  if (!apiKey) return null;
  // Required here, not imported at the top, so builds without a key never touch it.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const sdk = require('react-native-purchases') as PurchasesModule;
  return { sdk, apiKey };
}

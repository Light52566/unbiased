// The web app has no in-app purchases (web checkout is #312): never bundle RevenueCat's SDK.
import type { PurchasesEnv, PurchasesModule } from './sdk';

export type { PurchasesEnv, PurchasesModule } from './sdk';

export function purchasesKey(_env: PurchasesEnv): string | null {
  return null;
}

export function loadPurchases(
  _env?: PurchasesEnv,
): { sdk: PurchasesModule; apiKey: string } | null {
  return null;
}

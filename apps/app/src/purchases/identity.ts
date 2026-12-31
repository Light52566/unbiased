// Who RevenueCat thinks is buying. Its app user id is the reader's Better Auth user id, which
// is how the API's webhook (#976) finds the reader. The SDK is configured only once a reader
// signs in, logs in again when another reader signs in on the same phone, and logs out when
// they sign out or delete their account. Calls run one after another, in the order asked.
import { loadPurchases, type PurchasesModule } from './sdk';

type Loaded = { sdk: PurchasesModule; apiKey: string } | null;

let loaded: Loaded | undefined;
let configured = false;
/** The app user id last given to RevenueCat; null after a log out. */
let currentUser: string | null = null;
let queue: Promise<void> = Promise.resolve();

/** The SDK, loaded on first use; null where purchases are unavailable. */
export function getPurchases(): Loaded {
  if (loaded === undefined) loaded = loadPurchases();
  return loaded;
}

/** Whether purchases can work in this build (a native build with a key). */
export function purchasesAvailable(): boolean {
  return getPurchases() !== null;
}

async function apply(userId: string | null): Promise<void> {
  const purchases = getPurchases();
  if (!purchases) return;
  const Purchases = purchases.sdk.default;
  if (!configured) {
    // Nobody signed in yet: wait, so no anonymous RevenueCat customer is ever made.
    if (!userId) return;
    Purchases.configure({
      apiKey: purchases.apiKey,
      appUserID: userId,
      // No advertising ids (IDFA, Android advertising id) are collected or sent.
      deviceIdentifierCollectionMode: purchases.sdk.DEVICE_IDENTIFIER_COLLECTION_MODE.MANUAL_ONLY,
      diagnosticsEnabled: false,
    });
    configured = true;
    currentUser = userId;
    return;
  }
  if (userId === currentUser) return;
  if (userId) {
    await Purchases.logIn(userId);
    currentUser = userId;
  } else {
    await Purchases.logOut();
    currentUser = null;
  }
}

/**
 * Makes RevenueCat's app user id follow the signed-in reader (null: signed out). Resolves once
 * this and every earlier call are done; rejects if this one failed.
 */
export function syncPurchasesUser(userId: string | null): Promise<void> {
  const step = queue.then(() => apply(userId));
  queue = step.catch(() => {});
  return step;
}

/**
 * Whether RevenueCat is set to exactly this reader right now, so a purchase or restore lands
 * on their account and no one else's.
 */
export async function purchasesUserIs(userId: string): Promise<boolean> {
  const purchases = getPurchases();
  if (!purchases || !configured) return false;
  await queue;
  return currentUser === userId && (await purchases.sdk.default.getAppUserID()) === userId;
}

/** Forgets the loaded SDK and its state, so each test starts as a fresh app. */
export function resetPurchasesForTests(): void {
  loaded = undefined;
  configured = false;
  currentUser = null;
  queue = Promise.resolve();
}

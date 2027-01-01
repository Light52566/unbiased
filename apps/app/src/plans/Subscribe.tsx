import type { PlanId } from '@unbiased/shared';
import { Link } from 'expo-router';
import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, Platform, Pressable, Text, View } from 'react-native';

import type { PlanStatus } from '@/account/usePlanUsage';
import { type PaidPlan, type PurchaseOutcome, usePurchases } from '@/purchases/usePurchases';
import { useTheme } from '@/theme/useTheme';

type Action = { kind: 'buy'; plan: PaidPlan; from: PlanId | undefined } | { kind: 'restore' };

/** What to tell the reader after a buy or restore; null when there is nothing to say. */
function outcomeKey(outcome: PurchaseOutcome, action: Action) {
  switch (outcome) {
    case 'cancelled':
      return null;
    case 'done':
      return action.kind === 'buy' ? 'done' : 'restored';
    case 'pending':
      // Diamond to Gold starts at the next renewal: the API keeps Diamond until then.
      return action.kind === 'buy' && action.from === 'diamond' && action.plan === 'gold'
        ? 'downgrade'
        : 'pending';
    default:
      return outcome;
  }
}

function Button({
  label,
  accessibilityLabel,
  onPress,
  disabled,
  filled,
}: {
  label: string;
  accessibilityLabel?: string;
  onPress: () => void;
  disabled?: boolean;
  filled?: boolean;
}) {
  const { colors, spacing, fontSize, radius } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled: !!disabled, busy: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={{
        alignSelf: 'flex-start',
        borderWidth: 1,
        borderColor: colors.primary,
        borderRadius: radius.md,
        padding: spacing.sm,
        backgroundColor: filled ? colors.primary : undefined,
        opacity: disabled ? 0.6 : 1,
      }}
    >
      <Text
        style={{
          color: filled ? colors.background : colors.primary,
          fontSize: fontSize.md,
          fontWeight: filled ? '700' : '400',
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

/**
 * Buying Gold or Diamond in the phone app: the store's prices, buy, restore and the store's
 * subscriptions page, with what Apple and Google ask to be next to a buy button. On the web
 * (and in builds without a store key) it says where to subscribe instead.
 */
export function Subscribe({
  currentPlan,
  planStatus = 'ready',
  onRetryPlan,
  withoutLinks,
}: {
  /** The reader's plan from GET /me/usage; undefined when signed out or not loaded. */
  currentPlan: PlanId | undefined;
  /**
   * Whether `currentPlan` is known yet. Until it is there are no buy buttons: they could offer
   * the plan the reader already pays for.
   */
  planStatus?: PlanStatus;
  /** Asks GET /me/usage again when `planStatus` is `error`. */
  onRetryPlan?: () => void;
  /**
   * Shown under the message whenever there are no buy buttons, and so none of the privacy and
   * terms links that go with them.
   */
  withoutLinks?: ReactNode;
}) {
  const { t } = useTranslation();
  const { colors, spacing, fontSize } = useTheme();
  const purchases = usePurchases();
  const [message, setMessage] = useState<string | null>(null);
  const text = { color: colors.text, fontSize: fontSize.md };
  const muted = { color: colors.textMuted, fontSize: fontSize.sm };

  let instead: ReactNode = null;
  if (purchases.status === 'unavailable') {
    instead = (
      <Text testID="subscribe-unavailable" style={{ ...text, fontWeight: '600' }}>
        {Platform.OS === 'web' ? t('plans.web') : t('plans.notForSale')}
      </Text>
    );
  } else if (purchases.needsSignIn) {
    instead = <Text style={text}>{t('plans.signInToBuy')}</Text>;
  } else if (purchases.status === 'loading') {
    instead = (
      <ActivityIndicator accessibilityLabel={t('plans.storeLoading')} color={colors.primary} />
    );
  } else if (purchases.status === 'error') {
    instead = (
      <View style={{ gap: spacing.sm }}>
        <Text accessibilityRole="alert" style={text}>
          {t('plans.storeError')}
        </Text>
        <Button label={t('plans.retry')} onPress={purchases.retry} />
      </View>
    );
  }
  if (instead) {
    return (
      <View style={{ gap: spacing.md }}>
        {instead}
        {withoutLinks}
      </View>
    );
  }

  const run = async (action: Action) => {
    setMessage(null);
    const outcome =
      action.kind === 'buy' ? await purchases.buy(action.plan) : await purchases.restore();
    const key = outcomeKey(outcome, action);
    if (!key) return;
    const plan = action.kind === 'buy' ? t(`plan.${action.plan}`) : undefined;
    const current = currentPlan ? t(`plan.${currentPlan}`) : undefined;
    setMessage(t(`plans.outcome.${key}`, { plan, current }));
  };

  const ios = Platform.OS === 'ios';
  const busy = purchases.busy !== null;
  return (
    <View style={{ gap: spacing.md }}>
      {planStatus === 'loading' ? (
        <ActivityIndicator accessibilityLabel={t('plans.planLoading')} color={colors.primary} />
      ) : null}
      {planStatus === 'error' ? (
        <View style={{ gap: spacing.sm }}>
          <Text accessibilityRole="alert" style={text}>
            {t('plans.planError')}
          </Text>
          {onRetryPlan ? <Button label={t('plans.retry')} onPress={onRetryPlan} /> : null}
        </View>
      ) : null}
      {(planStatus === 'ready' ? purchases.packages : [])
        .filter((pkg) => pkg.plan !== currentPlan)
        .map((pkg) => {
          const plan = t(`plan.${pkg.plan}`);
          return (
            <View key={pkg.plan} testID={`buy-${pkg.plan}`} style={{ gap: spacing.xs }}>
              <Text style={{ ...text, fontWeight: '600' }}>
                {t('plans.perMonth', { price: pkg.priceText })}
              </Text>
              <Button
                filled
                label={t('plans.buy', { plan })}
                accessibilityLabel={t('plans.buyLabel', { plan, price: pkg.priceText })}
                disabled={busy}
                onPress={() => void run({ kind: 'buy', plan: pkg.plan, from: currentPlan })}
              />
            </View>
          );
        })}
      {message ? (
        <Text accessibilityLiveRegion="polite" accessibilityRole="alert" style={text}>
          {message}
        </Text>
      ) : null}
      <Text style={muted}>{ios ? t('plans.renewsIos') : t('plans.renewsAndroid')}</Text>
      <Text style={muted}>{ios ? t('plans.cancelIos') : t('plans.cancelAndroid')}</Text>
      {/* Apple and Google look for the privacy policy and terms next to the buy buttons. */}
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing.md }}>
        <Link
          href="/privacy"
          accessibilityRole="link"
          style={{ color: colors.primary, fontSize: fontSize.sm }}
        >
          {t('privacy.link')}
        </Link>
        <Link
          href="/terms"
          accessibilityRole="link"
          style={{ color: colors.primary, fontSize: fontSize.sm }}
        >
          {t('terms.link')}
        </Link>
      </View>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm }}>
        <Button
          label={t('plans.restore')}
          disabled={busy}
          onPress={() => void run({ kind: 'restore' })}
        />
        <Button
          label={t('plans.manage')}
          disabled={busy}
          onPress={() => void purchases.manage().catch(() => setMessage(t('plans.outcome.error')))}
        />
      </View>
    </View>
  );
}

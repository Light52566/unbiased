import type { Plan } from '@unbiased/shared';
import { Link } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, Pressable, Text, useWindowDimensions, View } from 'react-native';

import { useDocumentTitle } from '@/a11y/useDocumentTitle';
import { usePlanUsage } from '@/account/usePlanUsage';
import { PageScrollView } from '@/components/PageScroll';
import { Subscribe } from '@/plans/Subscribe';
import { usePlans } from '@/plans/usePlans';
import { layout } from '@/theme/layout';
import { useTheme } from '@/theme/useTheme';

/** From this window width the plans sit side by side; narrower, they are stacked. */
const SIDE_BY_SIDE_WIDTH = 600;

function PlanCard({ plan, current }: { plan: Plan; current: boolean }) {
  const { t, i18n } = useTranslation();
  const { colors, spacing, fontSize, radius } = useTheme();
  const name = t(`plan.${plan.id}`);
  const line = { color: colors.text, fontSize: fontSize.md };
  return (
    <View
      testID={`plan-${plan.id}`}
      style={{
        flex: 1,
        gap: spacing.sm,
        padding: spacing.md,
        borderRadius: radius.md,
        borderWidth: current ? 2 : 1,
        borderColor: current ? colors.primary : colors.border,
        backgroundColor: colors.surface,
      }}
    >
      <Text
        accessibilityRole="header"
        accessibilityLabel={current ? t('plans.currentLabel', { plan: name }) : undefined}
        style={{ color: colors.text, fontSize: fontSize.lg, fontWeight: '700' }}
      >
        {name}
      </Text>
      {current ? (
        // The header already says it to screen readers.
        <Text
          importantForAccessibility="no-hide-descendants"
          accessibilityElementsHidden
          aria-hidden
          style={{ color: colors.primary, fontSize: fontSize.sm, fontWeight: '600' }}
        >
          {t('plans.current')}
        </Text>
      ) : null}
      <Text style={line}>{plan.allSources ? t('plans.outletsAll') : t('plans.outletsFree')}</Text>
      <Text style={line}>
        {t('plans.words', { words: plan.snippetWordsPerMonth.toLocaleString(i18n.language) })}
      </Text>
      <Text style={line}>
        {plan.customSources === 0
          ? t('plans.ownNone')
          : t('plans.own', { n: plan.customSources.toLocaleString(i18n.language) })}
      </Text>
    </View>
  );
}

/**
 * Free, Gold and Diamond with their limits from GET /plans, the reader's plan marked, and the
 * paywall: buying in the phone app at the store's prices. Limit-reached states and Settings
 * open it through PlansLink.
 */
export default function PlansScreen() {
  const { t } = useTranslation();
  useDocumentTitle(t('plans.title'));
  const { colors, spacing, fontSize, radius } = useTheme();
  const { width } = useWindowDimensions();
  const plans = usePlans();
  const { needsAccount, usage, planStatus, retryPlan } = usePlanUsage();
  const muted = { color: colors.textMuted, fontSize: fontSize.sm };

  let body;
  if (plans.isPending) {
    body = <ActivityIndicator accessibilityLabel={t('plans.loading')} color={colors.primary} />;
  } else if (plans.isError) {
    body = (
      <View style={{ gap: spacing.sm, alignItems: 'flex-start' }}>
        <Text accessibilityRole="alert" style={{ color: colors.text, fontSize: fontSize.md }}>
          {t('plans.error')}
        </Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => void plans.refetch()}
          style={{
            borderWidth: 1,
            borderColor: colors.primary,
            borderRadius: radius.md,
            padding: spacing.sm,
          }}
        >
          <Text style={{ color: colors.primary, fontSize: fontSize.md }}>{t('plans.retry')}</Text>
        </Pressable>
      </View>
    );
  } else {
    body = (
      <View
        style={{
          flexDirection: width >= SIDE_BY_SIDE_WIDTH ? 'row' : 'column',
          gap: spacing.md,
        }}
      >
        {plans.data.map((plan) => (
          <PlanCard key={plan.id} plan={plan} current={usage?.plan.id === plan.id} />
        ))}
      </View>
    );
  }

  return (
    <PageScrollView
      contentInsetAdjustmentBehavior="automatic"
      style={{ flex: 1, backgroundColor: colors.background }}
      contentContainerStyle={[layout.page, { padding: spacing.lg, gap: spacing.md }]}
    >
      <Text accessibilityRole="header" style={{ color: colors.text, fontSize: fontSize.xl }}>
        {t('plans.title')}
      </Text>
      <Text style={{ color: colors.text, fontSize: fontSize.md }}>{t('plans.intro')}</Text>
      {needsAccount ? (
        <View style={{ gap: spacing.xs }}>
          <Text style={muted}>{t('plans.signedOut')}</Text>
          <Link
            href="/sign-in"
            accessibilityRole="link"
            style={{ color: colors.primary, fontSize: fontSize.md }}
          >
            {t('auth.signIn')}
          </Link>
        </View>
      ) : null}
      {body}
      <Subscribe
        currentPlan={usage?.plan.id}
        planStatus={planStatus}
        onRetryPlan={retryPlan}
        // Where Subscribe shows no links of its own (web, signed out, no store key), the terms
        // are still one tap away; next to the buy buttons Subscribe links them itself.
        withoutLinks={
          <Text style={{ color: colors.text, fontSize: fontSize.md }}>
            {t('plans.termsIntro')}{' '}
            <Link href="/terms" accessibilityRole="link" style={{ color: colors.primary }}>
              {t('plans.termsLink')}
            </Link>
          </Text>
        }
      />
    </PageScrollView>
  );
}

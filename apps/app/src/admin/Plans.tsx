import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { PLAN_IDS, PlanLimitsSchema, type Plan, type PlanId } from '@unbiased/shared';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Switch, Text, TextInput, View } from 'react-native';

import { switchColors } from '@/theme/switchColors';
import { useTheme } from '@/theme/useTheme';

import { AdminError, adminApi } from './api';
import { Button, Card, Chip } from './ui';

function Field(props: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  numeric?: boolean;
}) {
  const { colors, spacing, fontSize, radius } = useTheme();
  return (
    <View style={{ gap: spacing.xs, flexGrow: 1, flexBasis: 150 }}>
      <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>{props.label}</Text>
      <TextInput
        accessibilityLabel={props.label}
        value={props.value}
        onChangeText={props.onChange}
        placeholder={props.placeholder}
        placeholderTextColor={colors.textMuted}
        keyboardType={props.numeric ? 'number-pad' : 'default'}
        autoCapitalize="none"
        autoCorrect={false}
        style={{
          color: colors.text,
          borderWidth: 1,
          borderColor: colors.border,
          borderRadius: radius.md,
          padding: spacing.sm,
        }}
      />
    </View>
  );
}

/** The limits of each plan. A change applies at once, without a deploy. */
export function Plans({ token }: { token: string }) {
  const { t } = useTranslation();
  const { colors, fontSize } = useTheme();
  const plans = useQuery({
    queryKey: ['admin', 'plans', token],
    queryFn: () => adminApi.plans(token),
  });
  return (
    <Card title={t('admin.plans.title')}>
      <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
        {t('admin.plans.intro')}
      </Text>
      {plans.isPending ? (
        <Text style={{ color: colors.textMuted }}>{t('admin.loading')}</Text>
      ) : plans.isError ? (
        <Text style={{ color: colors.text }}>{t('admin.error')}</Text>
      ) : (
        plans.data.map((plan) => <PlanForm key={plan.id} token={token} plan={plan} />)
      )}
    </Card>
  );
}

const toNumber = (text: string) => (/^\d+$/.test(text.trim()) ? Number(text) : NaN);

function PlanForm({ token, plan }: { token: string; plan: Plan }) {
  const { t } = useTranslation();
  const theme = useTheme();
  const { colors, spacing, fontSize } = theme;
  const queryClient = useQueryClient();
  const [words, setWords] = useState(String(plan.snippetWordsPerMonth));
  const [own, setOwn] = useState(String(plan.customSources));
  const [allSources, setAllSources] = useState(plan.allSources);
  const save = useMutation({
    mutationFn: () => adminApi.updatePlan(token, { id: plan.id, ...limits }),
    onSuccess: (plans) => queryClient.setQueryData(['admin', 'plans', token], plans),
  });
  const limits = {
    snippetWordsPerMonth: toNumber(words),
    customSources: toNumber(own),
    allSources,
  };
  const changed =
    limits.snippetWordsPerMonth !== plan.snippetWordsPerMonth ||
    limits.customSources !== plan.customSources ||
    allSources !== plan.allSources;
  const name = t(`plan.${plan.id}`);
  const label = (field: string) => `${name}: ${field}`;
  return (
    <View
      style={{
        gap: spacing.sm,
        paddingVertical: spacing.sm,
        borderTopWidth: 1,
        borderTopColor: colors.border,
      }}
    >
      <Text accessibilityRole="header" style={{ color: colors.text, fontSize: fontSize.md }}>
        {name}
      </Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm }}>
        <Field label={label(t('admin.plans.words'))} value={words} onChange={setWords} numeric />
        <Field label={label(t('admin.plans.ownSources'))} value={own} onChange={setOwn} numeric />
      </View>
      {/* Wraps: in Turkish the save button and switch alone are wider than a 320 px card. */}
      <View
        style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: spacing.sm }}
      >
        <Switch
          {...switchColors(theme)}
          accessibilityLabel={label(t('admin.plans.allSources'))}
          value={allSources}
          onValueChange={setAllSources}
        />
        <Text style={{ color: colors.text, fontSize: fontSize.sm, flexGrow: 1, flexBasis: 120 }}>
          {t(allSources ? 'admin.plans.allSources' : 'admin.plans.freeSources')}
        </Text>
        <Button
          label={t('admin.plans.save', { plan: name })}
          disabled={!changed || save.isPending || !PlanLimitsSchema.safeParse(limits).success}
          onPress={() => save.mutate()}
        />
      </View>
      {save.isError ? <Text style={{ color: colors.text }}>{t('admin.saveFailed')}</Text> : null}
    </View>
  );
}

/** 23:59:59 UTC on a YYYY-MM-DD day; null when blank, undefined when it is not a date. */
export function endOfDay(day: string): string | null | undefined {
  const text = day.trim();
  if (!text) return null;
  const date = new Date(`${text}T23:59:59.000Z`);
  const valid = !Number.isNaN(date.getTime()) && date.toISOString().startsWith(text);
  return valid && text.length === 10 ? date.toISOString() : undefined;
}

/** Give a reader a plan by hand, and who holds a paid plan now. */
export function PlanReaders({ token }: { token: string }) {
  const { t } = useTranslation();
  const { colors, spacing, fontSize } = useTheme();
  const queryClient = useQueryClient();
  const [email, setEmail] = useState('');
  const [plan, setPlan] = useState<PlanId>('gold');
  const [ends, setEnds] = useState('');
  const endsAt = endOfDay(ends);
  const key = ['admin', 'plan-readers', token];
  const readers = useQuery({ queryKey: key, queryFn: () => adminApi.planReaders(token) });
  const grant = useMutation({
    mutationFn: () =>
      adminApi.grantPlan(token, {
        email: email.trim(),
        plan,
        endsAt: plan === 'free' ? null : endsAt,
      }),
    onSuccess: (list) => {
      queryClient.setQueryData(key, list);
      setEmail('');
    },
  });
  const noAccount = grant.error instanceof AdminError && grant.error.status === 404;
  const text = { color: colors.text, fontSize: fontSize.sm };
  return (
    <Card title={t('admin.planReaders.title')}>
      <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
        {t('admin.planReaders.intro')}
      </Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm }}>
        <Field label={t('admin.planReaders.email')} value={email} onChange={setEmail} />
        <Field
          label={t('admin.planReaders.ends')}
          value={ends}
          onChange={setEnds}
          placeholder="2027-06-30"
        />
      </View>
      <View
        accessibilityRole="radiogroup"
        style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs }}
      >
        {PLAN_IDS.map((id) => (
          <Chip
            key={id}
            label={t(`plan.${id}`)}
            selected={id === plan}
            onPress={() => setPlan(id)}
          />
        ))}
      </View>
      <Button
        label={t('admin.planReaders.give')}
        disabled={!email.includes('@') || endsAt === undefined || grant.isPending}
        onPress={() => grant.mutate()}
      />
      {grant.isError ? (
        <Text accessibilityRole="alert" style={text}>
          {t(noAccount ? 'admin.planReaders.noAccount' : 'admin.saveFailed')}
        </Text>
      ) : null}
      {readers.isPending ? (
        <Text style={text}>{t('admin.loading')}</Text>
      ) : readers.isError ? (
        <Text style={text}>{t('admin.error')}</Text>
      ) : readers.data.length === 0 ? (
        <Text style={text}>{t('admin.planReaders.none')}</Text>
      ) : (
        readers.data.map((r) => (
          <Text key={`${r.email} ${r.grantedBy}`} style={text}>
            {r.email} · {t(`plan.${r.plan}`)} · {t(`admin.planReaders.by.${r.grantedBy}`)} ·{' '}
            {r.endsAt
              ? t('admin.planReaders.until', { day: r.endsAt.slice(0, 10) })
              : t('admin.planReaders.noEnd')}
          </Text>
        ))
      )}
    </Card>
  );
}

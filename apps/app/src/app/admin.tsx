import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  STATS_PERIODS,
  type AdminSource,
  type AdminStats,
  type LlmControlUpdate,
  type StatsPeriod,
  type StatsPoint,
} from '@unbiased/shared';
import { toggleA11y } from '@unbiased/ui';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, Switch, Text, TextInput, View } from 'react-native';

import { useDocumentTitle } from '@/a11y/useDocumentTitle';
import { AdminError, adminApi, readAdminToken, writeAdminToken } from '@/admin/api';
import { BarChart } from '@/admin/BarChart';
import { FeedbackList } from '@/admin/Feedback';
import { PlanReaders, Plans } from '@/admin/Plans';
import { Button, Card, Chip } from '@/admin/ui';
import { PageScrollView } from '@/components/PageScroll';
import { monitoringEnabled, sendTestError } from '@/monitoring';
import { layout } from '@/theme/layout';
import { switchColors } from '@/theme/switchColors';
import { useTheme } from '@/theme/useTheme';

/**
 * Owner-only dashboard at /admin: LLM usage and status, articles, active users, the LLM
 * switch and daily budget, and which news sources the worker fetches. Not linked from the
 * app; every call needs the server's ADMIN_TOKEN, which the owner types in here.
 */
export default function AdminScreen() {
  const { t } = useTranslation();
  useDocumentTitle(t('admin.title'));
  const [token, setToken] = useState(readAdminToken);
  const [error, setError] = useState<string>();
  const signOut = (reason?: string) => {
    writeAdminToken(null);
    setToken(null);
    setError(reason);
  };
  if (!token) {
    return (
      <SignIn
        error={error}
        onSignIn={(t) => {
          writeAdminToken(t);
          setToken(t);
          setError(undefined);
        }}
      />
    );
  }
  return <Dashboard token={token} onSignOut={signOut} />;
}

function SignIn({ onSignIn, error }: { onSignIn: (token: string) => void; error?: string }) {
  const { t } = useTranslation();
  const { colors, spacing, fontSize, radius } = useTheme();
  const [value, setValue] = useState('');
  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <View testID="admin-sign-in" style={[layout.page, { padding: spacing.lg }]}>
        <Text style={{ color: colors.text, fontSize: fontSize.md, marginBottom: spacing.sm }}>
          {t('admin.tokenIntro')}
        </Text>
        <TextInput
          accessibilityLabel={t('admin.tokenLabel')}
          value={value}
          onChangeText={setValue}
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          onSubmitEditing={() => value.trim() && onSignIn(value.trim())}
          style={{
            color: colors.text,
            borderWidth: 1,
            borderColor: colors.border,
            borderRadius: radius.md,
            padding: spacing.md,
            marginBottom: spacing.sm,
          }}
        />
        {error ? (
          <Text style={{ color: colors.text, marginBottom: spacing.sm }}>{error}</Text>
        ) : null}
        <Button label={t('admin.signIn')} onPress={() => value.trim() && onSignIn(value.trim())} />
      </View>
    </View>
  );
}

function Dashboard({ token, onSignOut }: { token: string; onSignOut: (reason?: string) => void }) {
  const { t } = useTranslation();
  const { colors, spacing, fontSize } = useTheme();
  const [period, setPeriod] = useState<StatsPeriod>('week');
  const queryClient = useQueryClient();
  const stats = useQuery({
    queryKey: ['admin', 'stats', period, token],
    queryFn: () => adminApi.stats(token, period),
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: (count, error) => !(error instanceof AdminError && error.status) && count < 1,
  });
  const update = useMutation({
    mutationFn: (change: LlmControlUpdate) => adminApi.updateLlm(token, change),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['admin', 'stats'] }),
  });

  const status = stats.error instanceof AdminError ? stats.error.status : undefined;
  useEffect(() => {
    if (status !== 401 && status !== 404) return;
    queryClient.removeQueries({ queryKey: ['admin'] });
    onSignOut(t(status === 401 ? 'admin.wrongToken' : 'admin.off'));
  }, [status, onSignOut, queryClient, t]);

  return (
    <PageScrollView
      contentInsetAdjustmentBehavior="automatic"
      style={{ flex: 1, backgroundColor: colors.background }}
      contentContainerStyle={[layout.page, { padding: spacing.lg, gap: spacing.lg }]}
    >
      <View
        accessibilityRole="radiogroup"
        style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs }}
      >
        {STATS_PERIODS.map((p) => (
          <Chip
            key={p}
            label={t(`admin.period.${p}`)}
            selected={p === period}
            onPress={() => setPeriod(p)}
          />
        ))}
      </View>
      {stats.isPending ? (
        <Text style={{ color: colors.textMuted }}>{t('admin.loading')}</Text>
      ) : stats.isError ? (
        <Text style={{ color: colors.text }}>{t('admin.error')}</Text>
      ) : (
        <>
          <LlmCard
            stats={stats.data}
            saving={update.isPending}
            failed={update.isError}
            onChange={(change) => update.mutate(change)}
          />
          <Totals stats={stats.data} />
          <Charts stats={stats.data} />
          <FetchHealth stats={stats.data} />
          <Purposes stats={stats.data} />
          <Models stats={stats.data} />
          <ModelCosts stats={stats.data} period={period} />
        </>
      )}
      <Plans token={token} />
      <PlanReaders token={token} />
      <Sources token={token} />
      <FeedbackList token={token} />
      {monitoringEnabled() ? <SentryTest /> : null}
      <Pressable accessibilityRole="button" onPress={() => onSignOut()}>
        <Text style={{ color: colors.primary, fontSize: fontSize.md }}>{t('admin.signOut')}</Text>
      </Pressable>
    </PageScrollView>
  );
}

const usd = (v: number) => `$${v < 10 ? v.toFixed(4) : v.toFixed(2)}`;
const count = (v: number) => Math.round(v).toLocaleString();

function LlmCard({
  stats,
  saving,
  failed,
  onChange,
}: {
  stats: AdminStats;
  saving: boolean;
  failed: boolean;
  onChange: (change: LlmControlUpdate) => void;
}) {
  const { t } = useTranslation();
  const theme = useTheme();
  const { colors, spacing, fontSize, radius } = theme;
  const { llm } = stats;
  const [draft, setDraft] = useState<string | null>(null);
  const budgetText = draft ?? (llm.dailyBudgetUsd === null ? '' : String(llm.dailyBudgetUsd));
  const parsed = Number(budgetText.replace(',', '.'));
  const valid =
    budgetText.trim() !== '' && Number.isFinite(parsed) && parsed >= 0 && parsed <= 1000;
  const muted = { color: colors.textMuted, fontSize: fontSize.sm };

  return (
    <Card title={t('admin.llm.title')}>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
        <Text style={{ color: colors.text, fontSize: fontSize.md }}>
          {t('admin.llm.scoring')}: {t(`admin.llm.state.${llm.state}`)}
        </Text>
        <Switch
          {...switchColors(theme)}
          accessibilityLabel={t('admin.llm.switch')}
          value={llm.enabled}
          disabled={saving}
          onValueChange={(enabled) => onChange({ enabled })}
        />
      </View>
      <Text style={muted}>
        {t('admin.llm.today', {
          spent: usd(llm.todaySpentUsd),
          budget: llm.dailyBudgetUsd === null ? t('admin.llm.noCap') : usd(llm.dailyBudgetUsd),
        })}
      </Text>
      <Text style={muted}>
        {t('admin.llm.providers', {
          anthropic: t(llm.providers.anthropic ? 'admin.llm.keySet' : 'admin.llm.keyMissing'),
          gemini: t(llm.providers.gemini ? 'admin.llm.keySet' : 'admin.llm.keyMissing'),
        })}
      </Text>
      <Text style={muted}>
        {t('admin.llm.lastCall', {
          at: llm.lastCallAt ? new Date(llm.lastCallAt).toLocaleString() : '—',
        })}
      </Text>
      <Text style={{ color: colors.text, fontSize: fontSize.md, marginTop: spacing.sm }}>
        {t('admin.llm.budgetLabel')}
      </Text>
      <Text style={muted}>
        {t(`admin.llm.budgetSource.${llm.budgetSource}`, {
          env: llm.envBudgetUsd === null ? t('admin.llm.noCap') : usd(llm.envBudgetUsd),
          share: Math.round(llm.geminiBudgetShare * 100),
        })}
      </Text>
      <View
        style={{ flexDirection: 'row', gap: spacing.sm, alignItems: 'center', flexWrap: 'wrap' }}
      >
        <TextInput
          accessibilityLabel={t('admin.llm.budgetLabel')}
          value={budgetText}
          onChangeText={setDraft}
          keyboardType="decimal-pad"
          placeholder="1.00"
          placeholderTextColor={colors.textMuted}
          style={{
            color: colors.text,
            borderWidth: 1,
            borderColor: colors.border,
            borderRadius: radius.md,
            padding: spacing.sm,
            minWidth: 100,
          }}
        />
        <Button
          label={t('admin.llm.save')}
          disabled={!valid || saving}
          onPress={() => {
            onChange({ dailyBudgetUsd: parsed });
            setDraft(null);
          }}
        />
        {llm.budgetSource === 'dashboard' ? (
          <Button
            label={t('admin.llm.useEnv')}
            disabled={saving}
            onPress={() => {
              onChange({ dailyBudgetUsd: null });
              setDraft(null);
            }}
          />
        ) : null}
      </View>
      {failed ? <Text style={{ color: colors.text }}>{t('admin.saveFailed')}</Text> : null}
    </Card>
  );
}

function Totals({ stats }: { stats: AdminStats }) {
  const { t } = useTranslation();
  const { totals } = stats;
  const tiles: [string, string][] = [
    [t('admin.totals.cost'), usd(totals.costUsd)],
    [t('admin.totals.calls'), count(totals.calls)],
    [t('admin.totals.inputTokens'), count(totals.inputTokens)],
    [t('admin.totals.outputTokens'), count(totals.outputTokens)],
    [t('admin.totals.articlesFetched'), count(totals.articlesFetched)],
    [t('admin.totals.articlesScored'), count(totals.articlesScored)],
    [t('admin.totals.articlesLlmScored'), count(totals.articlesLlmScored)],
    [t('admin.totals.activeUsers'), count(totals.activeUsers)],
  ];
  const { colors, spacing, fontSize, radius } = useTheme();
  return (
    <View style={{ gap: spacing.xs }}>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm }}>
        {tiles.map(([label, value]) => (
          <View
            key={label}
            accessible
            accessibilityLabel={`${label}: ${value}`}
            style={{
              flexGrow: 1,
              flexBasis: 150,
              padding: spacing.md,
              borderRadius: radius.md,
              backgroundColor: colors.surface,
            }}
          >
            <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>{label}</Text>
            <Text style={{ color: colors.text, fontSize: fontSize.lg }}>{value}</Text>
          </View>
        ))}
      </View>
      <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
        {t('admin.totals.activeUsersNote')}
      </Text>
    </View>
  );
}

type Metric = 'cost' | 'tokens' | 'articles' | 'users';
const METRICS: Record<Metric, { value: (p: StatsPoint) => number; format: (v: number) => string }> =
  {
    cost: { value: (p) => p.costUsd, format: usd },
    tokens: { value: (p) => p.inputTokens + p.outputTokens, format: count },
    articles: { value: (p) => p.articlesScored, format: count },
    users: { value: (p) => p.activeUsers, format: count },
  };

function Charts({ stats }: { stats: AdminStats }) {
  const { t } = useTranslation();
  const { spacing } = useTheme();
  const [metric, setMetric] = useState<Metric>('cost');
  if (stats.series.length < 2) return null;
  const title = t(`admin.chart.${metric}`, { bucket: t(`admin.bucket.${stats.bucket}`) });
  return (
    <Card title={title}>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs }}>
        {(Object.keys(METRICS) as Metric[]).map((m) => (
          <Chip
            key={m}
            label={t(`admin.metric.${m}`)}
            selected={m === metric}
            onPress={() => setMetric(m)}
          />
        ))}
      </View>
      <BarChart points={stats.series} label={title} {...METRICS[metric]} />
    </Card>
  );
}

/** Share of fetches that worked, leaving out those skipped for robots.txt; null when none ran. */
function successRate(ok: number, failed: number): number | null {
  return ok + failed > 0 ? ok / (ok + failed) : null;
}

/** A worker error can be pages long: a failing-source row stops at this many lines, with an ellipsis. */
const FAILING_ROW_LINES = 3;

/** Daily (or monthly) fetch success rate and the sources that failed most in the window. */
function FetchHealth({ stats }: { stats: AdminStats }) {
  const { t } = useTranslation();
  const { colors, spacing, fontSize } = useTheme();
  const sum = (key: 'fetchesOk' | 'fetchesFailed' | 'fetchesSkipped') =>
    stats.series.reduce((total, p) => total + p[key], 0);
  const [ok, failed, skipped] = [sum('fetchesOk'), sum('fetchesFailed'), sum('fetchesSkipped')];
  const detail = (rate: number | null, p: { ok: number; failed: number; skipped: number }) =>
    t('admin.fetch.detail', {
      rate:
        rate === null
          ? t('admin.fetch.none')
          : t('admin.fetch.percent', { value: Math.round(rate * 100) }),
      ok: count(p.ok),
      failed: count(p.failed),
      skipped: count(p.skipped),
    });
  const title = t('admin.fetch.title', { bucket: t(`admin.bucket.${stats.bucket}`) });
  return (
    <Card title={title}>
      <Text style={{ color: colors.text, fontSize: fontSize.sm }}>
        {detail(successRate(ok, failed), { ok, failed, skipped })}
      </Text>
      {stats.series.length >= 2 ? (
        <BarChart
          points={stats.series}
          label={title}
          value={(p) => successRate(p.fetchesOk, p.fetchesFailed) ?? 0}
          empty={(p) => successRate(p.fetchesOk, p.fetchesFailed) === null}
          format={(_, p) =>
            detail(successRate(p.fetchesOk, p.fetchesFailed), {
              ok: p.fetchesOk,
              failed: p.fetchesFailed,
              skipped: p.fetchesSkipped,
            })
          }
        />
      ) : null}
      <Text style={{ color: colors.textMuted, fontSize: fontSize.sm, marginTop: spacing.xs }}>
        {t('admin.fetch.failingTitle')}
      </Text>
      {stats.failingSources.length === 0 ? (
        <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
          {t('admin.fetch.noFailures')}
        </Text>
      ) : (
        <View accessibilityRole="list" style={{ gap: spacing.xs }}>
          {stats.failingSources.map((s) => (
            <Text
              key={s.id}
              numberOfLines={FAILING_ROW_LINES}
              ellipsizeMode="tail"
              style={{ color: colors.text, fontSize: fontSize.sm }}
            >
              {t('admin.fetch.failingRow', {
                name: s.name,
                country: s.country,
                failed: count(s.failed),
                fetches: count(s.fetches),
                status: s.lastStatus ?? t('admin.fetch.none'),
              })}
              {s.lastError ? (
                <Text style={{ color: colors.textMuted }}>{` · ${s.lastError}`}</Text>
              ) : null}
            </Text>
          ))}
        </View>
      )}
    </Card>
  );
}

/** What the LLM cost went to: pasted snippets or fetched stories, with each one's share. */
function Purposes({ stats }: { stats: AdminStats }) {
  const { t } = useTranslation();
  const { colors, fontSize } = useTheme();
  const tracked = stats.purposes.reduce((sum, p) => sum + p.costUsd, 0);
  // Calls from before the split was tracked; under $0.0001 it is only rounding.
  const untracked = stats.totals.costUsd - tracked;
  return (
    <Card title={t('admin.purposes.title')}>
      {stats.purposes.map((p) => (
        <Text key={p.purpose} style={{ color: colors.text, fontSize: fontSize.sm }}>
          {t('admin.purposes.row', {
            purpose: t(`admin.purposes.${p.purpose}`),
            cost: usd(p.costUsd),
            share: tracked > 0 ? Math.round((p.costUsd / tracked) * 100) : 0,
            tokens: count(p.inputTokens + p.outputTokens),
            input: count(p.inputTokens),
            output: count(p.outputTokens),
            calls: count(p.calls),
          })}
        </Text>
      ))}
      {untracked >= 0.0001 ? (
        <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
          {t('admin.purposes.untracked', { cost: usd(untracked) })}
        </Text>
      ) : null}
    </Card>
  );
}

function Models({ stats }: { stats: AdminStats }) {
  const { t } = useTranslation();
  const { colors, fontSize } = useTheme();
  if (stats.models.length === 0) return null;
  return (
    <Card title={t('admin.models')}>
      {stats.models.map((m) => (
        <Text key={m.model} style={{ color: colors.text, fontSize: fontSize.sm }}>
          {t('admin.modelRow', {
            model: m.model,
            calls: count(m.calls),
            input: count(m.inputTokens),
            output: count(m.outputTokens),
            cost: usd(m.costUsd),
          })}
        </Text>
      ))}
    </Card>
  );
}

/** Each model's cost in every period side by side; the selected period's column is bold. */
function ModelCosts({ stats, period }: { stats: AdminStats; period: StatsPeriod }) {
  const { t } = useTranslation();
  const { colors, spacing, fontSize } = useTheme();
  if (stats.modelCosts.length === 0) return null;
  const cell = (
    text: string,
    opts: { key?: string; first?: boolean; bold?: boolean; muted?: boolean } = {},
  ) => (
    <Text
      key={opts.key}
      style={{
        width: opts.first ? 180 : 96,
        textAlign: opts.first ? 'left' : 'right',
        color: opts.muted ? colors.textMuted : colors.text,
        fontSize: fontSize.sm,
        fontWeight: opts.bold ? '700' : '400',
        fontVariant: ['tabular-nums'],
      }}
    >
      {text}
    </Text>
  );
  return (
    <Card title={t('admin.modelCosts.title')}>
      <ScrollView horizontal>
        <View accessibilityRole="list" style={{ gap: spacing.xs }}>
          <View style={{ flexDirection: 'row', gap: spacing.sm }}>
            {cell(t('admin.modelCosts.model'), { first: true, muted: true })}
            {STATS_PERIODS.map((p) =>
              cell(t(`admin.period.${p}`), { key: p, muted: true, bold: p === period }),
            )}
          </View>
          {stats.modelCosts.map((m) => (
            <View
              key={m.model}
              accessibilityLabel={t('admin.modelCosts.row', {
                model: m.model,
                costs: STATS_PERIODS.map(
                  (p) => `${t(`admin.period.${p}`)} ${usd(m.costUsd[p])}`,
                ).join(', '),
              })}
              style={{ flexDirection: 'row', gap: spacing.sm }}
            >
              {cell(m.model, { first: true })}
              {STATS_PERIODS.map((p) => cell(usd(m.costUsd[p]), { key: p, bold: p === period }))}
            </View>
          ))}
        </View>
      </ScrollView>
      <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
        {t('admin.modelCosts.note')}
      </Text>
    </Card>
  );
}

/** Sends a test error to Sentry, to check its release and source-mapped stack trace. */
function SentryTest() {
  const { t } = useTranslation();
  const { colors, fontSize } = useTheme();
  const [eventId, setEventId] = useState<string>();
  return (
    <Card title={t('admin.sentryTest.title')}>
      <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
        {t('admin.sentryTest.intro')}
      </Text>
      <View style={{ flexDirection: 'row' }}>
        <Button label={t('admin.sentryTest.send')} onPress={() => setEventId(sendTestError())} />
      </View>
      {eventId ? (
        <Text
          accessibilityLiveRegion="polite"
          style={{ color: colors.text, fontSize: fontSize.sm }}
        >
          {t('admin.sentryTest.sent', { id: eventId })}
        </Text>
      ) : null}
    </Card>
  );
}

function Sources({ token }: { token: string }) {
  const { t } = useTranslation();
  const theme = useTheme();
  const { colors, spacing, fontSize, radius } = theme;
  const queryClient = useQueryClient();
  const [search, setSearch] = useState('');
  const sources = useQuery({
    queryKey: ['admin', 'sources', token],
    queryFn: () => adminApi.sources(token),
  });
  const toggle = useMutation({
    mutationFn: ({ ids, active }: { ids: string[]; active: boolean }) =>
      adminApi.setSourcesActive(token, ids, active),
    onMutate: ({ ids, active }) => {
      const key = ['admin', 'sources', token];
      queryClient.setQueryData<AdminSource[]>(key, (old) =>
        old?.map((s) => (ids.includes(s.id) ? { ...s, active } : s)),
      );
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['admin', 'sources'] }),
  });
  const freePlan = useMutation({
    mutationFn: ({ id, inFreePlan }: { id: string; inFreePlan: boolean }) =>
      adminApi.setSourcesFree(token, [id], inFreePlan),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['admin', 'sources'] }),
  });
  const shown = useMemo(() => {
    const q = search.trim().toLocaleLowerCase();
    const all = sources.data ?? [];
    if (!q) return all;
    return all.filter((s) =>
      [s.name, s.country, s.language, s.url].some((f) => f.toLocaleLowerCase().includes(q)),
    );
  }, [sources.data, search]);
  const freeCount = (sources.data ?? []).filter((s) => s.inFreePlan).length;
  const activeCount = (sources.data ?? []).filter((s) => s.active).length;

  return (
    <Card title={t('admin.sources.title')}>
      <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
        {t('admin.sources.intro', { active: activeCount, total: sources.data?.length ?? 0 })}
      </Text>
      <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
        {t('admin.sources.freeIntro', { count: freeCount })}
      </Text>
      <TextInput
        accessibilityLabel={t('admin.sources.search')}
        placeholder={t('admin.sources.search')}
        placeholderTextColor={colors.textMuted}
        value={search}
        onChangeText={setSearch}
        style={{
          color: colors.text,
          borderWidth: 1,
          borderColor: colors.border,
          borderRadius: radius.md,
          padding: spacing.sm,
        }}
      />
      {shown.length > 0 ? (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm }}>
          <Button
            label={t('admin.sources.allOn', { count: shown.length })}
            onPress={() => toggle.mutate({ ids: shown.map((s) => s.id), active: true })}
          />
          <Button
            label={t('admin.sources.allOff', { count: shown.length })}
            onPress={() => toggle.mutate({ ids: shown.map((s) => s.id), active: false })}
          />
        </View>
      ) : null}
      {sources.isPending ? (
        <Text style={{ color: colors.textMuted }}>{t('admin.loading')}</Text>
      ) : sources.isError ? (
        <Text style={{ color: colors.text }}>{t('admin.error')}</Text>
      ) : (
        shown.map((s) => (
          <View
            key={s.id}
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              paddingVertical: spacing.xs,
              borderBottomWidth: 1,
              borderBottomColor: colors.border,
            }}
          >
            <View style={{ flex: 1 }}>
              <Text style={{ color: colors.text, fontSize: fontSize.md }}>{s.name}</Text>
              <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
                {t('admin.sources.row', {
                  country: s.country,
                  language: s.language,
                  count: s.articlesLast7Days,
                })}
                {s.hasFeed ? '' : ` · ${t('admin.sources.noFeed')}`}
                {s.orphaned ? ` · ${t('admin.sources.orphaned')}` : ''}
              </Text>
            </View>
            {s.isCurated ? (
              <Pressable
                {...toggleA11y('checkbox', s.inFreePlan)}
                accessibilityLabel={t('admin.sources.freeSwitch', { name: s.name })}
                disabled={freePlan.isPending}
                onPress={() => freePlan.mutate({ id: s.id, inFreePlan: !s.inFreePlan })}
                style={{ padding: spacing.sm }}
              >
                <Text
                  style={{
                    color: s.inFreePlan ? colors.primary : colors.textMuted,
                    fontSize: fontSize.sm,
                  }}
                >
                  {t(s.inFreePlan ? 'admin.sources.free' : 'admin.sources.paid')}
                </Text>
              </Pressable>
            ) : null}
            <Switch
              {...switchColors(theme)}
              accessibilityLabel={t('admin.sources.switch', { name: s.name })}
              value={s.active}
              onValueChange={(active) => toggle.mutate({ ids: [s.id], active })}
            />
          </View>
        ))
      )}
      {toggle.isError || freePlan.isError ? (
        <Text style={{ color: colors.text }}>{t('admin.saveFailed')}</Text>
      ) : null}
    </Card>
  );
}

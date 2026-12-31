import { ApiError, CountryCodeSchema, LanguageTagSchema, type Source } from '@unbiased/shared';
import { getLocales } from 'expo-localization';
import { Link } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';

import { useDocumentTitle } from '@/a11y/useDocumentTitle';
import { usePlanUsage } from '@/account/usePlanUsage';
import { PageSectionList } from '@/components/PageScroll';
import { PlansLink } from '@/components/PlansLink';
import { SourceLists } from '@/components/SourceLists';
import {
  groupByCountry,
  isPredefined,
  isSelected,
  pickerSources,
  resetToPredefined,
  selectedIds,
  toggleSource,
} from '@/sources/prefs';
import { countryName } from '@/sources/region';
import { useAddSource, useDefaultSources, useRemoveSource } from '@/sources/useSources';
import { updateSourcePrefs } from '@/sources/useSourcePrefs';
import { switchColors } from '@/theme/switchColors';
import { layout } from '@/theme/layout';
import { useTheme } from '@/theme/useTheme';

function addErrorKey(error: unknown) {
  if (error instanceof ApiError) {
    if (error.code === 'language_required') return 'sources.languageRequired' as const;
    if (error.code === 'no_feed') return 'sources.noFeed' as const;
    if (error.code === 'account_required') return 'sources.accountRequired' as const;
    if (error.code === 'plan_limit_reached') return 'sources.limitReached' as const;
    if (error.status === 429) return 'sources.rateLimited' as const;
  }
  return 'sources.addFailed' as const;
}

export default function SourcesScreen() {
  const { t, i18n } = useTranslation();
  useDocumentTitle(t('sources.title'));
  const theme = useTheme();
  const { colors, spacing, fontSize, radius } = theme;
  const { loaded, prefs, sources, defaults, known } = useDefaultSources();
  const add = useAddSource();
  const { needsAccount, usage } = usePlanUsage();
  const own = usage?.customSources;
  const canAdd = !needsAccount && (!own || own.used < own.limit);
  const remove = useRemoveSource({ account: !!usage });

  const [url, setUrl] = useState('');
  const [country, setCountry] = useState(getLocales()[0]?.regionCode ?? '');
  const [language, setLanguage] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  const listed = pickerSources(sources.data ?? [], prefs);
  const visibleIds = listed.map((s) => s.id);
  const lockedIds = new Set(listed.filter((s) => s.locked).map((s) => s.id));
  // Until the saved choice is read, a switch shows the default, not the reader's. Without
  // GET /sources, `visibleIds` holds only the reader's own sources, so a toggle would save
  // a choice that drops every curated one.
  const canToggle = loaded && sources.data !== undefined;
  // `defaults` is null both before GET /sources answers and for an uncurated region.
  const predefined = isPredefined(prefs, sources.data ? defaults : undefined);

  const text = { color: colors.text, fontSize: fontSize.md };
  const muted = { color: colors.textMuted, fontSize: fontSize.sm };
  const input = [
    styles.input,
    { borderColor: colors.border, color: colors.text, padding: spacing.sm, fontSize: fontSize.md },
  ];
  const button = [
    styles.button,
    { borderColor: colors.primary, borderRadius: radius.md, padding: spacing.sm },
  ];

  const submit = () => {
    const code = country.trim().toUpperCase();
    const lang = language.trim();
    if (!CountryCodeSchema.safeParse(code).success)
      return setFormError(t('sources.invalidCountry'));
    if (lang && !LanguageTagSchema.safeParse(lang).success) {
      return setFormError(t('sources.invalidLanguage'));
    }
    setFormError(null);
    add.mutate(
      { url: url.trim(), country: code, ...(lang ? { language: lang } : {}) },
      { onSuccess: () => setUrl('') },
    );
  };

  const header = (
    <View style={{ gap: spacing.sm, marginBottom: spacing.md }}>
      <Text style={text}>{t('sources.intro')}</Text>
      <SourceLists
        prefs={prefs}
        enabled={canToggle && !prefs.legacySelectedIds}
        onChange={updateSourcePrefs}
      />
      <Text style={muted}>
        {predefined
          ? t('sources.predefinedOn')
          : t('sources.custom', {
              count: (selectedIds(prefs, defaults, known) ?? visibleIds).filter(
                (id) => !lockedIds.has(id),
              ).length,
            })}
      </Text>
      {lockedIds.size > 0 ? (
        <View style={{ gap: spacing.xs }}>
          <Text style={muted}>{t('sources.lockedNote')}</Text>
          <PlansLink />
        </View>
      ) : null}
      {predefined ? null : (
        <Pressable
          accessibilityRole="button"
          onPress={() => updateSourcePrefs(resetToPredefined)}
          style={button}
        >
          <Text style={{ color: colors.primary, fontSize: fontSize.md }}>
            {t('sources.predefined')}
          </Text>
        </Pressable>
      )}
      {sources.isPending ? (
        <ActivityIndicator accessibilityLabel={t('sources.loading')} color={colors.primary} />
      ) : null}
      {sources.isError ? (
        <View style={{ gap: spacing.sm }}>
          <Text style={muted}>{t('sources.error')}</Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => void sources.refetch()}
            style={button}
          >
            <Text style={{ color: colors.primary, fontSize: fontSize.md }}>
              {t('sources.retry')}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );

  const footer = (
    <View style={{ gap: spacing.sm, marginTop: spacing.lg }}>
      <Text accessibilityRole="header" style={{ color: colors.text, fontSize: fontSize.lg }}>
        {t('sources.addTitle')}
      </Text>
      {needsAccount ? (
        <View style={{ gap: spacing.xs }}>
          <Text style={text}>{t('sources.accountRequired')}</Text>
          <Link
            href="/sign-in"
            accessibilityRole="link"
            style={{ color: colors.primary, fontSize: fontSize.md }}
          >
            {t('auth.signIn')}
          </Link>
        </View>
      ) : null}
      {own ? (
        <Text style={muted}>
          {own.limit === 0 ? t('sources.ownNotInPlan') : t('sources.ownUsed', own)}
          {own.limit > 0 && own.used >= own.limit ? ` ${t('sources.ownFull')}` : ''}
        </Text>
      ) : null}
      {own && own.used >= own.limit ? <PlansLink /> : null}
      {canAdd ? (
        <>
          <TextInput
            accessibilityLabel={t('sources.urlLabel')}
            placeholder={t('sources.urlPlaceholder')}
            placeholderTextColor={colors.textMuted}
            value={url}
            onChangeText={setUrl}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            style={input}
          />
          <TextInput
            accessibilityLabel={t('sources.countryLabel')}
            placeholder={t('sources.countryPlaceholder')}
            placeholderTextColor={colors.textMuted}
            value={country}
            onChangeText={setCountry}
            autoCapitalize="characters"
            autoCorrect={false}
            maxLength={2}
            style={input}
          />
          <TextInput
            accessibilityLabel={t('sources.languageLabel')}
            placeholder={t('sources.languagePlaceholder')}
            placeholderTextColor={colors.textMuted}
            value={language}
            onChangeText={setLanguage}
            autoCapitalize="none"
            autoCorrect={false}
            style={input}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: add.isPending || !url.trim() }}
            disabled={add.isPending || !url.trim()}
            onPress={submit}
            style={button}
          >
            <Text style={{ color: colors.primary, fontSize: fontSize.md }}>
              {add.isPending ? t('sources.adding') : t('sources.add')}
            </Text>
          </Pressable>
        </>
      ) : null}
      {remove.isError ? <Text style={muted}>{t('sources.removeFailed')}</Text> : null}
      {formError ? (
        <Text style={muted}>{formError}</Text>
      ) : add.isError ? (
        <Text accessibilityRole="alert" style={muted}>
          {t(addErrorKey(add.error))}
        </Text>
      ) : add.isSuccess ? (
        <Text style={muted}>{t('sources.added', { name: add.data.name })}</Text>
      ) : null}
    </View>
  );

  const renderItem = ({ item }: { item: Source }) => (
    <View
      style={[
        styles.row,
        { borderColor: colors.border, padding: spacing.sm, backgroundColor: colors.surface },
      ]}
    >
      <View style={styles.rowText}>
        <Text style={text}>{item.name}</Text>
        <Text style={muted}>
          {[
            item.language,
            ...(item.isCurated ? [] : [t('sources.addedByYou')]),
            ...(item.locked ? [t('sources.locked')] : []),
          ].join(' · ')}
        </Text>
      </View>
      {item.isCurated ? null : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('sources.removeNamed', { name: item.name })}
          disabled={!canToggle || remove.isPending}
          onPress={() => remove.mutate(item.id)}
          hitSlop={8}
          style={{ marginRight: spacing.md }}
        >
          <Text style={{ color: colors.primary, fontSize: fontSize.sm }}>
            {t('sources.remove')}
          </Text>
        </Pressable>
      )}
      <Switch
        {...switchColors(theme)}
        accessibilityLabel={item.locked ? `${item.name}, ${t('sources.locked')}` : item.name}
        value={!item.locked && isSelected(prefs, item.id, defaults)}
        disabled={!canToggle || !!item.locked}
        onValueChange={() => {
          if (canToggle && !item.locked)
            updateSourcePrefs((p) => toggleSource(p, item.id, visibleIds, defaults));
        }}
      />
    </View>
  );

  return (
    <PageSectionList
      testID="sources-list"
      style={{ backgroundColor: colors.background }}
      contentContainerStyle={[layout.page, { padding: spacing.lg }]}
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      sections={groupByCountry(listed)}
      keyExtractor={(item) => item.id}
      renderItem={renderItem}
      renderSectionHeader={({ section }) => (
        <Text
          accessibilityRole="header"
          style={{
            color: colors.text,
            fontSize: fontSize.lg,
            marginTop: spacing.md,
            marginBottom: spacing.xs,
            backgroundColor: colors.background,
          }}
        >
          {countryName(section.country, i18n.language)}
        </Text>
      )}
      ListHeaderComponent={header}
      ListFooterComponent={footer}
    />
  );
}

const styles = StyleSheet.create({
  input: { borderWidth: 1, borderRadius: 8 },
  button: { borderWidth: 1, alignItems: 'center' },
  row: { flexDirection: 'row', alignItems: 'center', borderBottomWidth: 1 },
  rowText: { flex: 1, gap: 2 },
});

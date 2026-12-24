import { useMemo, useState, type ReactNode } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { BookOpenText, RefreshCw, Search } from 'lucide-react-native';
import {
  ActionButton,
  InlineNotice,
  ScreenContainer,
  ScreenHeader,
  SectionHeader,
  StateView,
  StatusPill,
} from '../../components/common';
import { useAppShell } from '../../state/AppShellContext';
import { layout, minimumTouchTarget, radius, spacing, typeScale } from '../../theme/tokens';
import {
  filterPromptTemplates,
  formatTemplateCacheTime,
  promptTemplateCategories,
  selectTemplatePromptForDraft,
} from './templateProjection';
import type {
  MobilePromptTemplate,
  MobileTemplateProviderFilter,
  MobileTemplateState,
} from './types';

function providerLabel(
  provider: MobilePromptTemplate['targetProvider'],
  copy: ReturnType<typeof useAppShell>['copy'],
): string {
  if (provider === 'any') return copy.templates.anyProvider;
  if (provider === 'codex') return copy.templates.providerCodex;
  if (provider === 'claude') return copy.templates.providerClaude;
  return copy.templates.providerAgy;
}

export function TemplateCatalogView({
  state,
  onRefresh,
  onInsertDraft,
  backAction,
}: {
  readonly state: MobileTemplateState;
  readonly onRefresh: () => void | Promise<void>;
  /** Fills a local Composer draft only. The view never submits or installs. */
  readonly onInsertDraft: (templateId: string, prompt: string) => void | Promise<void>;
  readonly backAction?: {
    readonly label: string;
    readonly onPress: () => void;
  };
}) {
  const { palette, copy } = useAppShell();
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<string | null>(null);
  const [provider, setProvider] = useState<MobileTemplateProviderFilter | null>(null);
  const [insertedId, setInsertedId] = useState<string | null>(null);
  const [insertError, setInsertError] = useState(false);
  const [insertingId, setInsertingId] = useState<string | null>(null);
  const loading = state.phase === 'loading';
  const hasTemplates = state.templates.length > 0;
  const categories = useMemo(
    () => promptTemplateCategories(state.templates),
    [state.templates],
  );
  const visible = useMemo(
    () => filterPromptTemplates(state.templates, { query, category, provider }),
    [category, provider, query, state.templates],
  );
  const canInsert = state.phase === 'ready' || state.phase === 'stale';
  const refreshDisabled =
    loading ||
    state.phase === 'disposed' ||
    state.phase === 'permission-denied' ||
    state.phase === 'unsupported' ||
    state.phase === 'revoked' ||
    state.phase === 'auth-rejected' ||
    state.phase === 'incompatible';
  const initialLoading = loading && !hasTemplates;
  const initialError = state.phase === 'error' && !hasTemplates;
  const initialOffline = state.phase === 'offline' && !hasTemplates;
  const providerFilters: ReadonlyArray<{
    readonly id: MobileTemplateProviderFilter | null;
    readonly label: string;
  }> = [
    { id: null, label: copy.templates.allProviders },
    { id: 'codex', label: copy.templates.providerCodex },
    { id: 'claude', label: copy.templates.providerClaude },
    { id: 'agy', label: copy.templates.providerAgy },
  ];
  const insertTemplate = async (templateId: string, prompt: string): Promise<void> => {
    if (insertingId !== null) return;
    setInsertedId(null);
    setInsertError(false);
    setInsertingId(templateId);
    try {
      await onInsertDraft(templateId, prompt);
      setInsertedId(templateId);
    } catch {
      setInsertError(true);
    } finally {
      setInsertingId(null);
    }
  };

  let body: ReactNode;
  if (initialLoading || state.phase === 'idle') {
    body = (
      <StateView
        kind="loading"
        title={copy.templates.loadingTitle}
        body={copy.templates.loadingBody}
      />
    );
  } else if (state.phase === 'permission-denied') {
    body = (
      <StateView
        kind="error"
        title={copy.templates.permissionTitle}
        body={copy.templates.permissionBody}
      />
    );
  } else if (state.phase === 'unsupported') {
    body = (
      <StateView
        kind="error"
        title={copy.templates.unsupportedTitle}
        body={copy.templates.unsupportedBody}
      />
    );
  } else if (state.phase === 'revoked') {
    body = (
      <StateView
        kind="error"
        title={copy.templates.revokedTitle}
        body={copy.templates.revokedBody}
      />
    );
  } else if (state.phase === 'auth-rejected') {
    body = (
      <StateView
        kind="error"
        title={copy.templates.authRejectedTitle}
        body={copy.templates.authRejectedBody}
      />
    );
  } else if (state.phase === 'incompatible') {
    body = (
      <StateView
        kind="error"
        title={copy.templates.incompatibleTitle}
        body={copy.templates.incompatibleBody}
      />
    );
  } else if (state.phase === 'timeout' && !hasTemplates) {
    body = (
      <StateView
        kind="error"
        title={copy.templates.timeoutTitle}
        body={copy.templates.timeoutBody}
        action={
          <ActionButton
            label={copy.templates.retry}
            icon={RefreshCw}
            onPress={() => void onRefresh()}
            testID="retry-templates-timeout"
          />
        }
      />
    );
  } else if (initialOffline) {
    body = (
      <StateView
        kind="offline"
        title={copy.templates.offlineTitle}
        body={copy.templates.offlineBody}
        action={
          <ActionButton
            label={copy.templates.retry}
            icon={RefreshCw}
            onPress={() => void onRefresh()}
            testID="retry-templates"
          />
        }
      />
    );
  } else if (initialError) {
    body = (
      <StateView
        kind="error"
        title={
          state.errorCode === 'templates_unknown'
            ? copy.templates.unknownTitle
            : copy.templates.errorTitle
        }
        body={
          state.errorCode === 'templates_unknown'
            ? copy.templates.unknownBody
            : state.errorCode === 'templates_invalid'
              ? copy.templates.invalidNotice
              : copy.templates.errorBody
        }
        action={
          <ActionButton
            label={copy.templates.retry}
            icon={RefreshCw}
            onPress={() => void onRefresh()}
            testID="retry-templates"
          />
        }
      />
    );
  } else if (state.phase === 'empty') {
    body = (
      <View style={styles.flex}>
        {state.truncated ? (
          <View style={styles.inlineMargin}>
            <InlineNotice text={copy.templates.truncatedNotice} tone="warning" />
          </View>
        ) : null}
        <StateView
          kind="empty"
          title={copy.templates.emptyTitle}
          body={copy.templates.emptyBody}
        />
      </View>
    );
  } else {
    body = (
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <ScrollView
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          contentContainerStyle={styles.content}
        >
          {state.phase === 'stale' || state.phase === 'offline' ? (
            <View style={styles.inlineMargin}>
              <InlineNotice
                text={`${copy.templates.staleNotice} ${formatTemplateCacheTime(state.cachedAt)}`}
                tone="warning"
              />
            </View>
          ) : null}
          {state.errorCode === 'templates_invalid' ? (
            <View style={styles.inlineMargin}>
              <InlineNotice text={copy.templates.invalidNotice} tone="warning" />
            </View>
          ) : null}
          {state.truncated ? (
            <View style={styles.inlineMargin}>
              <InlineNotice text={copy.templates.truncatedNotice} tone="warning" />
            </View>
          ) : null}
          {insertedId ? (
            <View style={styles.inlineMargin}>
              <InlineNotice text={copy.templates.insertedNotice} tone="success" />
            </View>
          ) : null}
          {insertError ? (
            <View style={styles.inlineMargin}>
              <InlineNotice text={copy.templates.draftInsertFailed} tone="danger" />
            </View>
          ) : null}
          <View style={styles.inlineMargin}>
            <InlineNotice
              text={copy.templates.desktopBoundary}
              tone="info"
            />
          </View>

          <View
            style={[
              styles.searchBox,
              { borderColor: palette.border, backgroundColor: palette.surface },
            ]}
          >
            <Search color={palette.muted} size={17} />
            <TextInput
              accessibilityLabel={copy.templates.search}
              value={query}
              onChangeText={(value) => {
                setQuery(value);
                setInsertedId(null);
                setInsertError(false);
              }}
              placeholder={copy.templates.search}
              placeholderTextColor={palette.faint}
              autoCapitalize="none"
              autoCorrect={false}
              maxLength={120}
              style={[styles.searchInput, { color: palette.text }]}
            />
          </View>

          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.filterRow}
          >
            {providerFilters.map((entry) => {
              const selected = provider === entry.id;
              return (
                <Pressable
                  key={entry.id ?? 'all'}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  accessibilityLabel={entry.label}
                  onPress={() => {
                    setProvider(entry.id);
                    setInsertedId(null);
                    setInsertError(false);
                  }}
                  style={[
                    styles.chip,
                    {
                      borderColor: selected ? palette.accent : palette.border,
                      backgroundColor: selected ? palette.accentSoft : palette.surface,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.chipLabel,
                      { color: selected ? palette.accentText : palette.textSecondary },
                    ]}
                  >
                    {entry.label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>

          {categories.length > 0 ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.filterRow}
            >
              {[null, ...categories].map((entry) => {
                const selected = category === entry;
                const label = entry ?? copy.templates.allCategories;
                return (
                  <Pressable
                    key={entry ?? 'all-categories'}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    accessibilityLabel={label}
                    onPress={() => {
                      setCategory(entry);
                      setInsertedId(null);
                      setInsertError(false);
                    }}
                    style={[
                      styles.chip,
                      {
                        borderColor: selected ? palette.accent : palette.border,
                        backgroundColor: selected ? palette.accentSoft : palette.surface,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.chipLabel,
                        { color: selected ? palette.accentText : palette.textSecondary },
                      ]}
                    >
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : null}

          <SectionHeader
            title={copy.templates.listTitle}
            detail={`${visible.length} ${copy.templates.templates}`}
          />
          {visible.length === 0 ? (
            <StateView
              kind="empty"
              title={copy.templates.noMatchTitle}
              body={copy.templates.noMatchBody}
            />
          ) : (
            <View style={styles.list}>
              {visible.map((template) => {
                const prompt = selectTemplatePromptForDraft(state.templates, template.id);
                const enabled = canInsert && prompt !== null;
                return (
                  <View
                    key={template.id}
                    style={[
                      styles.template,
                      { borderColor: palette.border, backgroundColor: palette.surface },
                    ]}
                    testID={`template-${template.id}`}
                  >
                    <View style={styles.templateHead}>
                      <Text
                        style={[styles.templateTitle, styles.flexCopy, { color: palette.text }]}
                        maxFontSizeMultiplier={1.7}
                      >
                        {template.title}
                      </Text>
                      <StatusPill label={providerLabel(template.targetProvider, copy)} />
                    </View>
                    {template.category ? (
                      <Text style={[styles.templateMeta, { color: palette.accentText }]}>
                        {template.category}
                      </Text>
                    ) : null}
                    {template.description ? (
                      <Text
                        style={[styles.templateDescription, { color: palette.muted }]}
                        maxFontSizeMultiplier={1.8}
                      >
                        {template.description}
                      </Text>
                    ) : null}
                    <Text
                      style={[styles.templatePrompt, { color: palette.textSecondary }]}
                      maxFontSizeMultiplier={1.8}
                      numberOfLines={4}
                    >
                      {template.prompt}
                    </Text>
                    <View style={styles.templateActions}>
                      <ActionButton
                        label={copy.templates.useInDraft}
                        icon={BookOpenText}
                        variant="secondary"
                        compact
                        disabled={!enabled || insertingId !== null}
                        onPress={() => {
                          if (!enabled || prompt === null) return;
                          void insertTemplate(template.id, prompt);
                        }}
                        testID={`use-template-${template.id}`}
                      />
                    </View>
                  </View>
                );
              })}
            </View>
          )}
          <Text style={[styles.draftHint, { color: palette.muted }]} maxFontSizeMultiplier={1.8}>
            {copy.templates.draftOnly}
          </Text>
        </ScrollView>
      </KeyboardAvoidingView>
    );
  }

  return (
    <ScreenContainer>
      <ScreenHeader
        title={copy.templates.title}
        subtitle={copy.templates.subtitle}
        backAction={backAction}
        right={
          <ActionButton
            label={copy.templates.refresh}
            icon={RefreshCw}
            variant="secondary"
            compact
            disabled={refreshDisabled}
            onPress={() => void onRefresh()}
            testID="refresh-templates"
          />
        }
      />
      {body}
    </ScreenContainer>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
  content: {
    paddingBottom: spacing.xxxl,
  },
  inlineMargin: {
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
  },
  searchBox: {
    marginHorizontal: spacing.lg,
    minHeight: minimumTouchTarget,
    paddingHorizontal: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.control,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  searchInput: {
    flex: 1,
    minHeight: minimumTouchTarget,
    fontSize: typeScale.body,
    lineHeight: 22,
  },
  filterRow: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    gap: spacing.sm,
  },
  chip: {
    minHeight: minimumTouchTarget,
    minWidth: 64,
    paddingHorizontal: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.control,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chipLabel: {
    fontSize: typeScale.label,
    fontWeight: '600',
  },
  list: {
    paddingHorizontal: spacing.lg,
    gap: spacing.sm,
  },
  template: {
    padding: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    gap: spacing.sm,
  },
  templateHead: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
  },
  flexCopy: {
    flex: 1,
    minWidth: 0,
  },
  templateTitle: {
    fontSize: typeScale.body,
    lineHeight: 22,
    fontWeight: '700',
  },
  templateMeta: {
    fontSize: typeScale.caption,
    lineHeight: 17,
    fontWeight: '700',
  },
  templateDescription: {
    fontSize: typeScale.label,
    lineHeight: 19,
  },
  templatePrompt: {
    fontSize: 12,
    lineHeight: 18,
  },
  templateActions: {
    alignItems: 'flex-start',
  },
  draftHint: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
    fontSize: 12,
    lineHeight: 18,
  },
});

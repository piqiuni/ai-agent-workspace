import type { ReactNode } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { BarChart3, CircleHelp, RefreshCw } from 'lucide-react-native';
import {
  ActionButton,
  InlineNotice,
  ScreenContainer,
  ScreenHeader,
  SectionHeader,
  StateView,
} from '../../components/common';
import { useAppShell } from '../../state/AppShellContext';
import { layout, minimumTouchTarget, radius, spacing, typeScale } from '../../theme/tokens';
import {
  formatUsagePercent,
  formatUsageTimestamp,
  formatUsageTokens,
  formatUsageUsd,
} from './usageFormat';
import { BudgetRow, QuotaRow } from './UsageQuotaSections';
import {
  MOBILE_USAGE_RANGES,
  type MobileUsageCostRow,
  type MobileUsageRange,
  type MobileUsageState,
} from './types';

function rangeLabel(range: MobileUsageRange, labels: Record<MobileUsageRange, string>): string {
  return labels[range];
}

function costLabel(
  kind: MobileUsageCostRow['kind'],
  copy: ReturnType<typeof useAppShell>['copy'],
): string {
  if (kind === 'native') return copy.usage.nativeCost;
  if (kind === 'estimated-api') return copy.usage.estimatedApi;
  if (kind === 'estimated-subscription') return copy.usage.estimatedSubscription;
  return copy.usage.unpriced;
}

function Metric({
  label,
  value,
  detail,
}: {
  readonly label: string;
  readonly value: string;
  readonly detail?: string;
}) {
  const { palette } = useAppShell();
  return (
    <View style={[styles.metric, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <Text style={[styles.metricLabel, { color: palette.muted }]} maxFontSizeMultiplier={1.7}>
        {label}
      </Text>
      <Text style={[styles.metricValue, { color: palette.text }]} maxFontSizeMultiplier={1.6}>
        {value}
      </Text>
      {detail ? (
        <Text style={[styles.metricDetail, { color: palette.muted }]} maxFontSizeMultiplier={1.8}>
          {detail}
        </Text>
      ) : null}
    </View>
  );
}

export function UsageSummaryView({
  state,
  onLoad,
  onRefresh,
  backAction,
}: {
  readonly state: MobileUsageState;
  readonly onLoad: (range: MobileUsageRange) => void | Promise<void>;
  readonly onRefresh: () => void | Promise<void>;
  readonly backAction?: {
    readonly label: string;
    readonly onPress: () => void;
  };
}) {
  const { palette, copy } = useAppShell();
  const summary = state.summary;
  const modelsTruncated = summary?.truncatedArrays.includes('byModel') ?? false;
  const quotasTruncated = summary?.truncatedArrays.includes('quotas') ?? false;
  const now = summary?.generatedAt ?? Date.now();
  const rangeLabels: Record<MobileUsageRange, string> = {
    today: copy.usage.rangeToday,
    '7d': copy.usage.range7d,
    '30d': copy.usage.range30d,
    all: copy.usage.rangeAll,
  };
  const loading = state.phase === 'loading';
  const hasSummary = summary !== null;
  const initialLoading = loading && !hasSummary;
  const initialError = state.phase === 'error' && !hasSummary;
  const initialOffline = state.phase === 'offline' && !hasSummary;

  let body: ReactNode;
  if (initialLoading || state.phase === 'idle') {
    body = (
      <StateView
        kind="loading"
        title={copy.usage.loadingTitle}
        body={copy.usage.loadingBody}
      />
    );
  } else if (state.phase === 'permission-denied') {
    body = (
      <StateView
        kind="error"
        title={copy.usage.permissionTitle}
        body={copy.usage.permissionBody}
      />
    );
  } else if (state.phase === 'unsupported') {
    body = (
      <StateView
        kind="error"
        title={copy.usage.unsupportedTitle}
        body={copy.usage.unsupportedBody}
      />
    );
  } else if (state.phase === 'revoked') {
    body = (
      <StateView
        kind="error"
        title={copy.usage.revokedTitle}
        body={copy.usage.revokedBody}
      />
    );
  } else if (state.phase === 'auth-rejected') {
    body = (
      <StateView
        kind="error"
        title={copy.usage.authRejectedTitle}
        body={copy.usage.authRejectedBody}
      />
    );
  } else if (state.phase === 'incompatible') {
    body = (
      <StateView
        kind="error"
        title={copy.usage.incompatibleTitle}
        body={copy.usage.incompatibleBody}
      />
    );
  } else if (state.phase === 'timeout') {
    body = (
      <StateView
        kind="error"
        title={copy.usage.timeoutTitle}
        body={copy.usage.timeoutBody}
        action={
          <ActionButton
            label={copy.usage.retry}
            icon={RefreshCw}
            onPress={() => void onRefresh()}
            testID="retry-usage-timeout"
          />
        }
      />
    );
  } else if (initialOffline) {
    body = (
      <StateView
        kind="offline"
        title={copy.usage.offlineTitle}
        body={copy.usage.offlineBody}
        action={
          <ActionButton
            label={copy.usage.retry}
            icon={RefreshCw}
            onPress={() => void onRefresh()}
            testID="retry-usage"
          />
        }
      />
    );
  } else if (initialError) {
    body = (
      <StateView
        kind="error"
        title={
          state.errorCode === 'usage_unknown'
            ? copy.usage.unknownTitle
            : copy.usage.errorTitle
        }
        body={
          state.errorCode === 'usage_unknown'
            ? copy.usage.unknownBody
            : copy.usage.errorBody
        }
        action={
          <ActionButton
            label={copy.usage.retry}
            icon={RefreshCw}
            onPress={() => void onRefresh()}
            testID="retry-usage"
          />
        }
      />
    );
  } else if (!summary || summary.isEmpty) {
    const emptyIsStale = summary?.isEmpty === true && state.phase === 'stale';
    body = (
      <StateView
        kind={emptyIsStale ? 'offline' : 'empty'}
        title={emptyIsStale ? copy.usage.staleNotice : copy.usage.emptyTitle}
        body={
          emptyIsStale
            ? `${copy.usage.emptyBody} ${formatUsageTimestamp(summary?.sync.lastSyncedAt)}`
            : copy.usage.emptyBody
        }
        action={
          emptyIsStale ? (
            <ActionButton
              label={copy.usage.retry}
              icon={RefreshCw}
              onPress={() => void onRefresh()}
              testID="refresh-stale-empty-usage"
            />
          ) : undefined
        }
      />
    );
  } else {
    body = (
      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={styles.content}>
        {state.phase === 'stale' || state.phase === 'offline' ? (
          <View style={styles.noticeBlock}>
            <InlineNotice
              text={`${copy.usage.staleNotice} ${formatUsageTimestamp(summary.sync.lastSyncedAt)}`}
              tone="warning"
            />
          </View>
        ) : null}
        {loading ? (
          <View style={styles.noticeBlock}>
            <InlineNotice text={copy.usage.refreshing} tone="info" />
          </View>
        ) : null}
        {state.errorCode === 'usage_invalid' ? (
          <View style={styles.noticeBlock}>
            <InlineNotice text={copy.usage.invalidNotice} tone="danger" />
          </View>
        ) : null}
        {summary.truncatedArrays.length > 0 ? (
          <View style={styles.noticeBlock}>
            <InlineNotice text={copy.usage.truncatedNotice} tone="warning" />
          </View>
        ) : null}

        <SectionHeader
          title={copy.usage.overview}
          detail={`${copy.usage.syncedHosts}: ${summary.sync.hostsSynced}/${summary.sync.hostsTotal}`}
        />
        <View style={styles.metrics}>
          <Metric
            label={copy.usage.totalTokens}
            value={formatUsageTokens(summary.totals.totalTokens)}
            detail={`${summary.totals.sessionsCount} ${copy.usage.sessions}`}
          />
          <Metric
            label={copy.usage.cacheHitRate}
            value={
              summary.totals.cacheHitRate === null
                ? copy.usage.unknown
                : formatUsagePercent(summary.totals.cacheHitRate * 100, 1)
            }
            detail={copy.usage.cacheHitDetail}
          />
          <Metric
            label={copy.usage.knownCost}
            value={formatUsageUsd(summary.cost.totalKnownUsd)}
            detail={copy.usage.knownCostDetail}
          />
          <Metric
            label={copy.usage.unpricedSessions}
            value={String(summary.cost.unpricedSessions)}
            detail={formatUsageTokens(summary.cost.unpricedTokens)}
          />
        </View>

        {summary.cost.unpricedSessions > 0 || summary.cost.unpricedTokens > 0 ? (
          <View style={styles.noticeBlock}>
            <InlineNotice
              text={
                summary.cost.coverage === 'unpriced'
                  ? copy.usage.unpricedOnlyNotice
                  : copy.usage.partialUnpricedNotice
              }
              tone="warning"
            />
          </View>
        ) : null}

        <SectionHeader title={copy.usage.honestCost} detail={copy.usage.costPolicy} />
        <View style={[styles.list, { borderColor: palette.border, backgroundColor: palette.surface }]}>
          {summary.cost.rows.map((row) => (
            <View
              key={row.kind}
              style={[
                styles.costRow,
                { borderBottomColor: palette.border },
                row.kind === 'unpriced' ? styles.lastRow : null,
              ]}
            >
              <View style={styles.flexCopy}>
                <Text style={[styles.rowLabel, { color: palette.text }]} maxFontSizeMultiplier={1.7}>
                  {costLabel(row.kind, copy)}
                </Text>
                <Text style={[styles.rowDetail, { color: palette.muted }]} maxFontSizeMultiplier={1.8}>
                  {row.kind === 'native'
                    ? copy.usage.nativeDetail
                    : row.kind === 'unpriced'
                      ? `${formatUsageTokens(summary.cost.unpricedTokens)} · ${summary.cost.unpricedSessions} ${copy.usage.sessions}`
                      : copy.usage.apiEquivalent}
                </Text>
              </View>
              <Text style={[styles.rowValue, { color: palette.text }]} maxFontSizeMultiplier={1.6}>
                {row.amountUsd === null ? copy.usage.unknown : formatUsageUsd(row.amountUsd)}
              </Text>
            </View>
          ))}
        </View>

        <SectionHeader title={copy.usage.tokenBreakdown} />
        <View style={[styles.breakdown, { borderColor: palette.border, backgroundColor: palette.surface }]}>
          <Text style={[styles.rowDetail, { color: palette.muted }]} maxFontSizeMultiplier={1.8}>
            {copy.usage.input}: {formatUsageTokens(summary.totals.inputTokens)}
            {' · '}
            {copy.usage.cached}: {formatUsageTokens(summary.totals.cachedInputTokens)}
            {' · '}
            {copy.usage.cacheWrite}: {formatUsageTokens(summary.totals.cacheWriteTokens)}
            {' · '}
            {copy.usage.output}: {formatUsageTokens(summary.totals.outputTokens)}
            {' · '}
            {copy.usage.reasoning}: {formatUsageTokens(summary.totals.reasoningTokens)}
          </Text>
        </View>

        <SectionHeader title={copy.usage.quotas} detail={copy.usage.readOnly} />
        {summary.quotas.length === 0 ? (
          <Text
            style={[
              styles.emptySection,
              { color: quotasTruncated ? palette.warning : palette.muted },
            ]}
          >
            {quotasTruncated ? copy.usage.truncatedNotice : copy.usage.noQuotas}
          </Text>
        ) : (
          <View style={styles.stack}>
            {summary.quotas.map((quota) => (
              <QuotaRow key={quota.key} quota={quota} now={now} copy={copy} />
            ))}
          </View>
        )}

        <SectionHeader title={copy.usage.budgets} />
        <View style={styles.stack}>
          {summary.budgets.map((budget) => (
            <BudgetRow key={budget.scope} budget={budget} copy={copy} />
          ))}
        </View>

        <SectionHeader title={copy.usage.unpricedModels} />
        <View style={[styles.breakdown, { borderColor: palette.border, backgroundColor: palette.surface }]}>
          {modelsTruncated ? (
            <Text style={[styles.rowDetail, { color: palette.warning }]} maxFontSizeMultiplier={1.8}>
              {copy.usage.modelsTruncatedNotice}
            </Text>
          ) : null}
          {summary.unpricedModels.length === 0 && !summary.unknownModelPresent ? (
            modelsTruncated ? null : (
              <Text style={[styles.rowDetail, { color: palette.success }]}>
                {copy.usage.noUnpricedModels}
              </Text>
            )
          ) : (
            <Text style={[styles.rowDetail, { color: palette.warning }]} maxFontSizeMultiplier={1.8}>
              {[
                ...summary.unpricedModels,
                ...(summary.unknownModelPresent ? [copy.usage.unknownModel] : []),
              ].join(' · ')}
            </Text>
          )}
        </View>

        <SectionHeader title={copy.usage.mixedModels} />
        <View style={[styles.breakdown, { borderColor: palette.border, backgroundColor: palette.surface }]}>
          {summary.mixedModels.length === 0 ? (
            modelsTruncated ? (
              <Text style={[styles.rowDetail, { color: palette.warning }]} maxFontSizeMultiplier={1.8}>
                {copy.usage.modelsTruncatedNotice}
              </Text>
            ) : (
              <Text style={[styles.rowDetail, { color: palette.success }]}>
                {copy.usage.noMixedModels}
              </Text>
            )
          ) : (
            <Text style={[styles.rowDetail, { color: palette.warning }]} maxFontSizeMultiplier={1.8}>
              {`${summary.mixedModels.join(' · ')} · ${copy.usage.mixedModelNotice}`}
            </Text>
          )}
        </View>

        <View style={styles.syncFooter}>
          <CircleHelp color={palette.muted} size={15} />
          <Text style={[styles.rowDetail, { color: palette.muted }]} maxFontSizeMultiplier={1.8}>
            {summary.sync.state === 'never'
              ? copy.usage.neverSynced
              : `${formatUsageTimestamp(summary.sync.lastSyncedAt)} · ${
                  summary.sync.state === 'stale'
                    ? copy.usage.syncStale
                    : copy.usage.syncFresh
                }`}
          </Text>
        </View>
      </ScrollView>
    );
  }

  return (
    <ScreenContainer>
      <ScreenHeader
        title={copy.usage.title}
        subtitle={copy.usage.subtitle}
        backAction={backAction}
        right={
          <ActionButton
            label={copy.usage.refresh}
            icon={RefreshCw}
            variant="secondary"
            compact
            disabled={loading || state.phase === 'disposed'}
            onPress={() => void onRefresh()}
            testID="refresh-usage"
          />
        }
      />
      <View style={styles.rangeRow}>
        {MOBILE_USAGE_RANGES.map((range) => {
          const selected = state.range === range;
          return (
            <Pressable
              key={range}
              accessibilityRole="button"
              accessibilityState={{ selected, disabled: loading }}
              accessibilityLabel={rangeLabel(range, rangeLabels)}
              disabled={loading}
              onPress={() => void onLoad(range)}
              testID={`usage-range-${range}`}
              style={[
                styles.rangeButton,
                {
                  borderColor: selected ? palette.accent : palette.border,
                  backgroundColor: selected ? palette.accentSoft : palette.surface,
                  opacity: loading ? 0.55 : 1,
                },
              ]}
            >
              <Text
                style={[
                  styles.rangeLabel,
                  { color: selected ? palette.accentText : palette.textSecondary },
                ]}
                maxFontSizeMultiplier={1.7}
              >
                {rangeLabel(range, rangeLabels)}
              </Text>
            </Pressable>
          );
        })}
      </View>
      {body}
      <View style={styles.readOnlyFooter}>
        <BarChart3 color={palette.faint} size={15} />
        <Text style={[styles.footerText, { color: palette.faint }]} maxFontSizeMultiplier={1.8}>
          {copy.usage.readOnlyBoundary}
        </Text>
      </View>
    </ScreenContainer>
  );
}

const styles = StyleSheet.create({
  content: {
    paddingBottom: spacing.xxxl,
  },
  rangeRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.sm,
  },
  rangeButton: {
    minHeight: minimumTouchTarget,
    minWidth: 64,
    paddingHorizontal: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.control,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rangeLabel: {
    fontSize: typeScale.label,
    fontWeight: '600',
  },
  noticeBlock: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.sm,
  },
  metrics: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    paddingHorizontal: spacing.lg,
    gap: spacing.sm,
  },
  metric: {
    flexGrow: 1,
    flexBasis: '46%',
    minWidth: 140,
    minHeight: 100,
    padding: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
  },
  metricLabel: {
    fontSize: typeScale.caption,
    lineHeight: 16,
    fontWeight: '600',
  },
  metricValue: {
    marginTop: 6,
    fontSize: typeScale.title,
    lineHeight: 26,
    fontWeight: '700',
  },
  metricDetail: {
    marginTop: 4,
    fontSize: 11,
    lineHeight: 16,
  },
  list: {
    marginHorizontal: spacing.lg,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    overflow: 'hidden',
  },
  costRow: {
    minHeight: 64,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    borderBottomWidth: layout.hairline,
  },
  lastRow: {
    borderBottomWidth: 0,
  },
  breakdown: {
    marginHorizontal: spacing.lg,
    padding: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
  },
  stack: {
    paddingHorizontal: spacing.lg,
    gap: spacing.sm,
  },
  flexCopy: {
    flex: 1,
    minWidth: 0,
  },
  rowLabel: {
    fontSize: typeScale.label,
    lineHeight: 19,
    fontWeight: '600',
  },
  rowValue: {
    fontSize: typeScale.label,
    lineHeight: 19,
    fontWeight: '700',
  },
  rowDetail: {
    fontSize: 12,
    lineHeight: 17,
  },
  emptySection: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.sm,
    fontSize: 13,
    lineHeight: 19,
  },
  syncFooter: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  readOnlyFooter: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  footerText: {
    flex: 1,
    fontSize: 11,
    lineHeight: 16,
  },
});

import { StyleSheet, Text, View } from 'react-native';
import { StatusPill } from '../../components/common';
import { useAppShell } from '../../state/AppShellContext';
import { layout, radius, spacing, typeScale } from '../../theme/tokens';
import {
  formatUsageBudgetBillingMode,
  formatUsagePercent,
  formatUsageReset,
  formatUsageTokens,
  formatUsageUsd,
  formatUsageWindow,
} from './usageFormat';
import type {
  MobileUsageBudgetProjection,
  MobileUsageProviderId,
  MobileUsageQuotaProjection,
  MobileUsageQuotaWindowProjection,
  MobileUsageTone,
} from './types';

type AppCopy = ReturnType<typeof useAppShell>['copy'];

function toneToStatus(tone: MobileUsageTone): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  if (tone === 'danger') return 'danger';
  if (tone === 'warning') return 'warning';
  if (tone === 'success') return 'success';
  if (tone === 'unknown') return 'accent';
  return 'neutral';
}

function clampBar(value: number | null): number {
  if (value === null || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function providerLabel(
  provider: MobileUsageProviderId,
  labels: Record<MobileUsageProviderId, string>,
): string {
  return labels[provider];
}

function budgetScopeLabel(budget: MobileUsageBudgetProjection, copy: AppCopy): string {
  if (budget.scope === 'global') return copy.usage.globalBudget;
  return providerLabel(budget.scope, {
    codex: copy.usage.providerCodex,
    'claude-code': copy.usage.providerClaude,
    agy: copy.usage.providerAgy,
    delegation: copy.usage.providerDelegation,
  });
}

function budgetStatusLabel(
  status: MobileUsageBudgetProjection['status'],
  copy: AppCopy,
): string {
  if (status === 'exceeded') return copy.usage.budgetExceeded;
  if (status === 'warn') return copy.usage.budgetWarn;
  if (status === 'ok') return copy.usage.budgetOk;
  return copy.usage.budgetUnconfigured;
}

function QuotaWindowRow({
  label,
  window,
  now,
  copy,
}: {
  readonly label: string;
  readonly window: MobileUsageQuotaWindowProjection | null;
  readonly now: number;
  readonly copy: AppCopy;
}) {
  const { palette } = useAppShell();
  if (!window) {
    return (
      <View style={styles.quotaRow}>
        <View>
          <Text style={[styles.rowLabel, { color: palette.textSecondary }]}>{label}</Text>
          <Text style={[styles.rowDetail, { color: palette.muted }]}>{copy.usage.notReported}</Text>
        </View>
      </View>
    );
  }
  const known = window.remainingPercent !== null;
  const barWidth = `${clampBar(window.remainingPercent)}%` as `${number}%`;
  const barColor =
    window.tone === 'danger'
      ? palette.danger
      : window.tone === 'warning'
        ? palette.warning
        : window.tone === 'success'
          ? palette.success
          : palette.faint;
  return (
    <View style={styles.quotaRow}>
      <View style={styles.quotaHeading}>
        <Text style={[styles.rowLabel, { color: palette.textSecondary }]} maxFontSizeMultiplier={1.7}>
          {label} · {formatUsageWindow(window.windowMinutes)}
        </Text>
        <Text style={[styles.rowValue, { color: palette.text }]} maxFontSizeMultiplier={1.6}>
          {known
            ? `${formatUsagePercent(window.remainingPercent)} ${copy.usage.remaining}`
            : copy.usage.unknown}
        </Text>
      </View>
      <View style={[styles.track, { backgroundColor: palette.canvasMuted }]}>
        {known ? <View style={[styles.fill, { width: barWidth, backgroundColor: barColor }]} /> : null}
      </View>
      <Text style={[styles.rowDetail, { color: palette.muted }]} maxFontSizeMultiplier={1.8}>
        {window.usedPercent === null
          ? copy.usage.unknown
          : `${copy.usage.used} ${formatUsagePercent(window.usedPercent)}`}
        {' · '}
        {window.resetsAt === null
          ? copy.usage.resetUnknown
          : `${copy.usage.resetsIn} ${formatUsageReset(window.resetsAt, now)}`}
      </Text>
    </View>
  );
}

export function QuotaRow({
  quota,
  now,
  copy,
}: {
  readonly quota: MobileUsageQuotaProjection;
  readonly now: number;
  readonly copy: AppCopy;
}) {
  const { palette } = useAppShell();
  const creditText =
    quota.credits === null
      ? copy.usage.creditsUnknown
      : quota.credits.unlimited === true
        ? copy.usage.unlimitedCredits
        : quota.credits.balance !== null
          ? formatUsageUsd(quota.credits.balance)
          : quota.credits.hasCredits === false
            ? copy.usage.noCredits
            : copy.usage.creditsUnknown;
  return (
    <View style={[styles.panel, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <View style={styles.panelHead}>
        <View style={styles.flexCopy}>
          <Text style={[styles.panelTitle, { color: palette.text }]} maxFontSizeMultiplier={1.7}>
            {quota.hostLabel} · {quota.limitLabel ?? quota.limitId}
          </Text>
          <Text style={[styles.rowDetail, { color: palette.muted }]}>
            {providerLabel(quota.provider, {
              codex: copy.usage.providerCodex,
              'claude-code': copy.usage.providerClaude,
              agy: copy.usage.providerAgy,
              delegation: copy.usage.providerDelegation,
            })}
            {' · '}
            {quota.planType ?? copy.usage.planUnknown}
          </Text>
        </View>
        {quota.spendControlReached === true ? (
          <StatusPill label={copy.usage.spendControlReached} tone="danger" />
        ) : null}
      </View>
      <QuotaWindowRow label={copy.usage.primaryWindow} window={quota.primary} now={now} copy={copy} />
      <QuotaWindowRow
        label={copy.usage.secondaryWindow}
        window={quota.secondary}
        now={now}
        copy={copy}
      />
      <Text style={[styles.rowDetail, { color: palette.muted }]} maxFontSizeMultiplier={1.8}>
        {copy.usage.credits}: {creditText}
      </Text>
    </View>
  );
}

export function BudgetRow({
  budget,
  copy,
}: {
  readonly budget: MobileUsageBudgetProjection;
  readonly copy: AppCopy;
}) {
  const { palette } = useAppShell();
  const label = budgetScopeLabel(budget, copy);
  const billingLabel = formatUsageBudgetBillingMode(budget.billingMode, copy);
  const tone = toneToStatus(budget.tone);
  const usdWidth = `${clampBar(budget.usdUsedPercent)}%` as `${number}%`;
  const tokenWidth = `${clampBar(budget.tokenUsedPercent)}%` as `${number}%`;
  return (
    <View style={[styles.panel, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <View style={styles.panelHead}>
        <View style={styles.flexCopy}>
          <Text style={[styles.panelTitle, { color: palette.text }]}>{label}</Text>
          <Text
            style={[styles.rowDetail, { color: palette.muted }]}
            maxFontSizeMultiplier={1.8}
          >
            {billingLabel}
          </Text>
        </View>
        <StatusPill label={budgetStatusLabel(budget.status, copy)} tone={tone} />
      </View>
      {budget.status === 'unconfigured' ? (
        <Text style={[styles.rowDetail, { color: palette.muted }]}>
          {copy.usage.budgetUnconfigured}
        </Text>
      ) : (
        <>
          {budget.monthlyUsdLimit !== null ? (
            <View style={styles.budgetLine}>
              <Text style={[styles.rowLabel, { color: palette.textSecondary }]}>
                {formatUsageUsd(budget.usedUsd)} / {formatUsageUsd(budget.monthlyUsdLimit)}
                {' · '}
                {budget.usdUsedPercent === null
                  ? copy.usage.unknown
                  : formatUsagePercent(budget.usdUsedPercent)}
              </Text>
              <View style={[styles.track, { backgroundColor: palette.canvasMuted }]}>
                <View
                  style={[
                    styles.fill,
                    {
                      width: usdWidth,
                      backgroundColor:
                        budget.tone === 'danger'
                          ? palette.danger
                          : budget.tone === 'warning'
                            ? palette.warning
                            : palette.success,
                    },
                  ]}
                />
              </View>
              <Text style={[styles.rowDetail, { color: palette.muted }]}>
                {copy.usage.remaining}: {formatUsageUsd(budget.remainingUsd)}
              </Text>
            </View>
          ) : null}
          {budget.monthlyTokenLimit !== null ? (
            <View style={styles.budgetLine}>
              <Text style={[styles.rowLabel, { color: palette.textSecondary }]}>
                {formatUsageTokens(budget.usedTokens)} / {formatUsageTokens(budget.monthlyTokenLimit)}
                {' · '}
                {budget.tokenUsedPercent === null
                  ? copy.usage.unknown
                  : formatUsagePercent(budget.tokenUsedPercent)}
              </Text>
              <View style={[styles.track, { backgroundColor: palette.canvasMuted }]}>
                <View
                  style={[
                    styles.fill,
                    {
                      width: tokenWidth,
                      backgroundColor:
                        budget.tone === 'danger'
                          ? palette.danger
                          : budget.tone === 'warning'
                            ? palette.warning
                            : palette.success,
                    },
                  ]}
                />
              </View>
              <Text style={[styles.rowDetail, { color: palette.muted }]}>
                {copy.usage.remaining}: {formatUsageTokens(budget.remainingTokens)}
              </Text>
            </View>
          ) : null}
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: {
    padding: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    gap: spacing.sm,
  },
  panelHead: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
  },
  panelTitle: {
    fontSize: typeScale.bodySmall,
    lineHeight: 20,
    fontWeight: '700',
  },
  flexCopy: {
    flex: 1,
    minWidth: 0,
  },
  quotaRow: {
    gap: 5,
  },
  quotaHeading: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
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
  track: {
    height: 7,
    borderRadius: radius.pill,
    overflow: 'hidden',
  },
  fill: {
    height: '100%',
    borderRadius: radius.pill,
  },
  budgetLine: {
    gap: 5,
  },
});

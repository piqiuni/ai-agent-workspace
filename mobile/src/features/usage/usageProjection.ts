import {
  MOBILE_USAGE_PROVIDERS,
  type MobileUsageBudget,
  type MobileUsageBudgetScope,
  type MobileUsageBudgetProjection,
  type MobileUsageCostCoverage,
  type MobileUsageModelBreakdown,
  type MobileUsageOverview,
  type MobileUsageProviderBreakdown,
  type MobileUsageQuota,
  type MobileUsageQuotaProjection,
  type MobileUsageQuotaWindow,
  type MobileUsageQuotaWindowProjection,
  type MobileUsageSummaryProjection,
  type MobileUsageTone,
} from './types';

const PROVIDER_ORDER: Readonly<Record<(typeof MOBILE_USAGE_PROVIDERS)[number], number>> = {
  codex: 0,
  'claude-code': 1,
  agy: 2,
  delegation: 3,
};

function compareText(left: string, right: string): number {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  return a < b ? -1 : a > b ? 1 : left < right ? -1 : left > right ? 1 : 0;
}

function windowTone(window: MobileUsageQuotaWindow | null): MobileUsageTone {
  if (!window || window.remainingPercent === null) return 'unknown';
  if (window.remainingPercent <= 5) return 'danger';
  if (window.remainingPercent <= 20) return 'warning';
  return 'success';
}

function projectWindow(
  window: MobileUsageQuotaWindow | null,
): MobileUsageQuotaWindowProjection | null {
  if (!window) return null;
  return Object.freeze({ ...window, tone: windowTone(window) });
}

function quotaTone(quota: MobileUsageQuota): MobileUsageTone {
  if (quota.spendControlReached === true) return 'danger';
  const tones = [
    windowTone(quota.primary),
    windowTone(quota.secondary),
  ];
  if (tones.includes('danger')) return 'danger';
  if (tones.includes('warning')) return 'warning';
  if (tones.includes('success')) return 'success';
  return 'unknown';
}

function projectQuota(quota: MobileUsageQuota): MobileUsageQuotaProjection {
  return Object.freeze({
    key: `${quota.hostId}\u0000${quota.provider}\u0000${quota.limitId}`,
    hostId: quota.hostId,
    hostLabel: quota.hostName,
    provider: quota.provider,
    limitId: quota.limitId,
    limitLabel: quota.limitName,
    planType: quota.planType,
    primary: projectWindow(quota.primary),
    secondary: projectWindow(quota.secondary),
    credits: quota.credits,
    spendControlReached: quota.spendControlReached,
    sampledAt: quota.sampledAt,
    tone: quotaTone(quota),
  });
}

function budgetTone(status: MobileUsageBudget['status']): MobileUsageTone {
  if (status === 'exceeded') return 'danger';
  if (status === 'warn') return 'warning';
  if (status === 'ok') return 'success';
  return 'neutral';
}

function projectBudget(budget: MobileUsageBudget): MobileUsageBudgetProjection {
  return Object.freeze({ ...budget, tone: budgetTone(budget.status) });
}

function budgetScopeOrder(scope: MobileUsageBudgetScope): number {
  return scope === 'global' ? -1 : PROVIDER_ORDER[scope];
}

function costCoverage(overview: MobileUsageOverview): MobileUsageCostCoverage {
  const { sessionsCount, unpricedSessions } = overview.totals;
  if (sessionsCount === 0) return 'none';
  if (unpricedSessions === 0) return 'complete';
  if (unpricedSessions >= sessionsCount) return 'unpriced';
  return 'partial';
}

function resolveAlertTone(
  overview: MobileUsageOverview,
  quotas: readonly MobileUsageQuotaProjection[],
  budgets: readonly MobileUsageBudgetProjection[],
  coverage: MobileUsageCostCoverage,
  isEmpty: boolean,
): MobileUsageTone {
  if (isEmpty) return 'neutral';
  if (
    budgets.some((budget) => budget.tone === 'danger') ||
    quotas.some((quota) => quota.tone === 'danger')
  ) {
    return 'danger';
  }
  if (
    budgets.some((budget) => budget.tone === 'warning') ||
    quotas.some((quota) => quota.tone === 'warning') ||
    coverage === 'partial' ||
    coverage === 'unpriced' ||
    overview.syncMeta.stale
  ) {
    return 'warning';
  }
  return 'success';
}

function sortModels(
  models: readonly MobileUsageModelBreakdown[],
): readonly MobileUsageModelBreakdown[] {
  return Object.freeze(
    [...models].sort((left, right) => {
      if (left.totalTokens !== right.totalTokens) return right.totalTokens - left.totalTokens;
      const model = compareText(left.model, right.model);
      if (model !== 0) return model;
      return PROVIDER_ORDER[left.provider] - PROVIDER_ORDER[right.provider];
    }),
  );
}

function sortProviders(
  providers: readonly MobileUsageProviderBreakdown[],
): readonly MobileUsageProviderBreakdown[] {
  return Object.freeze(
    [...providers].sort(
      (left, right) => PROVIDER_ORDER[left.provider] - PROVIDER_ORDER[right.provider],
    ),
  );
}

function sortQuotas(
  quotas: readonly MobileUsageQuota[],
): readonly MobileUsageQuotaProjection[] {
  return Object.freeze(
    [...quotas]
      .sort((left, right) => {
        const host = compareText(left.hostName, right.hostName);
        if (host !== 0) return host;
        const provider = PROVIDER_ORDER[left.provider] - PROVIDER_ORDER[right.provider];
        if (provider !== 0) return provider;
        return compareText(left.limitId, right.limitId);
      })
      .map(projectQuota),
  );
}

function sortBudgets(
  budgets: readonly MobileUsageBudget[],
): readonly MobileUsageBudgetProjection[] {
  return Object.freeze(
    [...budgets]
      .sort((left, right) => budgetScopeOrder(left.scope) - budgetScopeOrder(right.scope))
      .map(projectBudget),
  );
}

export function projectMobileUsage(overview: MobileUsageOverview): MobileUsageSummaryProjection {
  const models = sortModels(overview.byModel);
  const providers = sortProviders(overview.byProvider);
  const quotas = sortQuotas(overview.quotas);
  const budgets = sortBudgets(overview.budgets);
  const coverage = costCoverage(overview);
  const isEmpty =
    overview.totals.sessionsCount === 0 &&
    overview.quotas.length === 0 &&
    budgets.every((budget) => budget.status === 'unconfigured');
  const unpricedModels = Object.freeze(
    [...new Set(
      models
        .filter((model) => model.costSource === 'unpriced' && model.model.toLowerCase() !== 'unknown')
        .map((model) => model.model),
    )].sort(compareText),
  );
  const mixedModels = Object.freeze(
    [...new Set(
      models
        .filter((model) => model.costSource === 'mixed' && model.model.toLowerCase() !== 'unknown')
        .map((model) => model.model),
    )].sort(compareText),
  );
  const unknownModelPresent = models.some((model) => model.model.toLowerCase() === 'unknown');
  const costRows = Object.freeze([
    Object.freeze({
      kind: 'native' as const,
      amountUsd: overview.byCost.nativeUsd,
      estimated: false,
    }),
    Object.freeze({
      kind: 'estimated-api' as const,
      amountUsd: overview.byCost.estimatedApiUsd,
      estimated: true,
    }),
    Object.freeze({
      kind: 'estimated-subscription' as const,
      amountUsd: overview.byCost.estimatedSubscriptionUsd,
      estimated: true,
    }),
    Object.freeze({
      kind: 'unpriced' as const,
      amountUsd: null,
      estimated: false,
    }),
  ]);
  const syncState =
    overview.syncMeta.lastSyncedAt === null
      ? 'never'
      : overview.syncMeta.stale
        ? 'stale'
        : 'fresh';
  return Object.freeze({
    range: overview.range,
    generatedAt: overview.generatedAt,
    isEmpty,
    alertTone: resolveAlertTone(overview, quotas, budgets, coverage, isEmpty),
    totals: overview.totals,
    cost: Object.freeze({
      coverage,
      nativeUsd: overview.byCost.nativeUsd,
      estimatedApiUsd: overview.byCost.estimatedApiUsd,
      estimatedSubscriptionUsd: overview.byCost.estimatedSubscriptionUsd,
      totalKnownUsd: overview.byCost.totalKnownUsd,
      unpricedTokens: overview.byCost.unpricedTokens,
      unpricedSessions: overview.byCost.unpricedSessions,
      rows: costRows,
    }),
    unpricedModels,
    mixedModels,
    unknownModelPresent,
    models,
    providers,
    quotas,
    budgets,
    sync: Object.freeze({
      state: syncState,
      lastSyncedAt: overview.syncMeta.lastSyncedAt,
      hostsSynced: overview.syncMeta.hostsSynced,
      hostsTotal: overview.syncMeta.hostsTotal,
    }),
    truncatedArrays: overview.truncatedArrays,
  });
}

import type { HostRow } from "../db/hosts.js";
import {
  defaultUsageBudgetLimit,
  resolveProviderBillingMode,
  roundUsd,
  sanitizeUsageText,
} from "./pricing.js";
import { listLedgerRowsForUser } from "./store.js";
import {
  USAGE_PROVIDERS,
  USAGE_RANGES,
  USAGE_SESSION_SORTS,
  USAGE_SORT_DIRS,
  UsageApiError,
  type UsageBillingMode,
  type UsageBudgetLimit,
  type UsageBudgetStatus,
  type UsageProviderId,
  type UsageQuotaItem,
  type UsageQuotaRecord,
  type UsageQuotaWindowView,
  type UsageRange,
  type UsageSessionSort,
  type UsageSortDir,
  type UsageTimeZone,
  type UsageUserSettings,
} from "./types.js";

const DAY_MS = 86_400_000;
const ALWAYS_BUDGET_PROVIDERS: readonly UsageProviderId[] = [
  "codex",
  "claude-code",
  "agy",
];
const RANGE_SET = new Set<string>(USAGE_RANGES);
const SORT_SET = new Set<string>(USAGE_SESSION_SORTS);
const SORT_DIR_SET = new Set<string>(USAGE_SORT_DIRS);
const PROVIDER_SET = new Set<string>(USAGE_PROVIDERS);

export function parseUsageRange(raw: unknown): UsageRange {
  if (raw === undefined || raw === null || raw === "") return "7d";
  if (typeof raw === "string" && RANGE_SET.has(raw)) return raw as UsageRange;
  throw new UsageApiError(
    400,
    "invalid_range",
    'range must be one of "today", "7d", "30d", or "all"',
  );
}

export function parseUsageSort(raw: unknown): UsageSessionSort {
  if (raw === undefined || raw === null || raw === "") return "recent";
  if (typeof raw === "string" && SORT_SET.has(raw)) return raw as UsageSessionSort;
  throw new UsageApiError(
    400,
    "invalid_sort",
    `sort must be one of ${USAGE_SESSION_SORTS.map((s) => `"${s}"`).join(", ")}`,
  );
}

export function parseUsageSortDir(raw: unknown): UsageSortDir {
  if (raw === undefined || raw === null || raw === "") return "desc";
  if (typeof raw === "string" && SORT_DIR_SET.has(raw)) return raw as UsageSortDir;
  throw new UsageApiError(
    400,
    "invalid_sort_dir",
    'sortDir must be one of "asc" or "desc"',
  );
}

export function parseOptionalProvider(raw: unknown): UsageProviderId | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw === "string" && PROVIDER_SET.has(raw)) return raw as UsageProviderId;
  throw new UsageApiError(
    400,
    "invalid_provider",
    'provider must be one of "codex", "claude-code", "agy", or "delegation"',
  );
}

export function parseOptionalFilterText(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 128) : null;
}

export function parseUsageTimeZone(
  rawOffset: unknown,
  rawName: unknown,
): UsageTimeZone {
  let offsetMinutes = 0;
  if (rawOffset !== undefined && rawOffset !== null && rawOffset !== "") {
    const str = String(rawOffset).trim();
    if (!/^-?\d+$/.test(str)) {
      throw new UsageApiError(
        400,
        "invalid_timezone",
        "tzOffsetMinutes must be an integer between -720 and 840",
      );
    }
    const parsed = Number.parseInt(str, 10);
    if (!Number.isSafeInteger(parsed) || parsed < -720 || parsed > 840) {
      throw new UsageApiError(
        400,
        "invalid_timezone",
        "tzOffsetMinutes must be an integer between -720 and 840",
      );
    }
    offsetMinutes = parsed;
  }
  const tzName =
    typeof rawName === "string" && rawName.trim()
      ? sanitizeUsageText(rawName.trim(), 64) || null
      : null;
  return { offsetMinutes, tzName };
}

export function localDayString(epochMs: number, offsetMinutes = 0): string {
  return new Date(epochMs + offsetMinutes * 60_000).toISOString().slice(0, 10);
}

export function rangeStartMs(
  range: UsageRange,
  now: number,
  offsetMinutes = 0,
): number | null {
  if (range === "all") return null;
  const offsetMs = offsetMinutes * 60_000;
  const d = new Date(now + offsetMs);
  const todayStart =
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - offsetMs;
  if (range === "today") return todayStart;
  if (range === "7d") return todayStart - 6 * DAY_MS;
  return todayStart - 29 * DAY_MS;
}

export function localMonthBounds(
  now: number,
  offsetMinutes = 0,
): { month: string; startMs: number } {
  const offsetMs = offsetMinutes * 60_000;
  const d = new Date(now + offsetMs);
  const year = d.getUTCFullYear();
  const monthIdx = d.getUTCMonth();
  const startMs = Date.UTC(year, monthIdx, 1) - offsetMs;
  const month = `${year}-${String(monthIdx + 1).padStart(2, "0")}`;
  return { month, startMs };
}

function roundPercent(value: number): number {
  return Math.round(value * 100) / 100;
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function buildQuotaWindowView(
  usedPercent: number | null,
  windowMinutes: number | null,
  resetsAt: number | null,
): UsageQuotaWindowView | null {
  if (usedPercent === null && windowMinutes === null && resetsAt === null) return null;
  const clampedUsed = usedPercent === null ? null : roundPercent(clampPercent(usedPercent));
  return {
    usedPercent: clampedUsed,
    remainingPercent: clampedUsed === null ? null : roundPercent(clampPercent(100 - clampedUsed)),
    windowMinutes,
    resetsAt,
  };
}

export function projectQuotas(
  records: UsageQuotaRecord[],
  hostsById: Map<string, HostRow>,
): UsageQuotaItem[] {
  return records.map((rec) => {
    const hostName = sanitizeUsageText(hostsById.get(rec.hostId)?.config.name ?? rec.hostId, 80);
    const hasCredits =
      rec.creditsHasCredits !== null || rec.creditsUnlimited !== null || rec.creditsBalance !== null;
    return {
      source: "native-rate-limit",
      hostId: rec.hostId,
      hostName,
      provider: rec.provider,
      limitId: rec.limitId,
      limitName: rec.limitName ? sanitizeUsageText(rec.limitName, 80) : null,
      planType: rec.planType ? sanitizeUsageText(rec.planType, 64) : null,
      primary: buildQuotaWindowView(
        rec.primaryUsedPercent,
        rec.primaryWindowMinutes,
        rec.primaryResetsAt,
      ),
      secondary: buildQuotaWindowView(
        rec.secondaryUsedPercent,
        rec.secondaryWindowMinutes,
        rec.secondaryResetsAt,
      ),
      credits: hasCredits
        ? {
            hasCredits: rec.creditsHasCredits,
            unlimited: rec.creditsUnlimited,
            balance: rec.creditsBalance,
          }
        : null,
      spendControlReached: rec.spendControlReached,
      sampledAt: rec.sampledAt,
    };
  });
}

export function resolveAllProviderModes(
  settings: UsageUserSettings,
  quotas: UsageQuotaRecord[],
): Map<UsageProviderId, UsageBillingMode> {
  const codexPlans = quotas.filter((q) => q.provider === "codex").map((q) => q.planType);
  const map = new Map<UsageProviderId, UsageBillingMode>();
  for (const provider of USAGE_PROVIDERS) {
    map.set(provider, resolveProviderBillingMode(provider, settings, codexPlans));
  }
  return map;
}

function buildBudgetStatus(
  scope: "global" | UsageProviderId,
  month: string,
  billingMode: UsageBillingMode | "mixed",
  limit: UsageBudgetLimit,
  usedUsd: number,
  usedTokens: number,
): UsageBudgetStatus {
  const safeUsd = roundUsd(usedUsd);
  const safeTokens = Math.max(0, Math.round(usedTokens));
  const usdUsedPercent =
    limit.monthlyUsdLimit !== null && limit.monthlyUsdLimit > 0
      ? roundPercent((safeUsd / limit.monthlyUsdLimit) * 100)
      : null;
  const remainingUsd =
    limit.monthlyUsdLimit !== null
      ? roundUsd(Math.max(0, limit.monthlyUsdLimit - safeUsd))
      : null;
  const tokenUsedPercent =
    limit.monthlyTokenLimit !== null && limit.monthlyTokenLimit > 0
      ? roundPercent((safeTokens / limit.monthlyTokenLimit) * 100)
      : null;
  const remainingTokens =
    limit.monthlyTokenLimit !== null
      ? Math.max(0, Math.round(limit.monthlyTokenLimit - safeTokens))
      : null;

  let status: UsageBudgetStatus["status"] = "unconfigured";
  if (usdUsedPercent !== null || tokenUsedPercent !== null) {
    const worst = Math.max(usdUsedPercent ?? 0, tokenUsedPercent ?? 0);
    if (worst >= 100) status = "exceeded";
    else if (worst >= limit.warnThresholdPercent) status = "warn";
    else status = "ok";
  }

  return {
    source: "user-budget",
    scope,
    month,
    monthUtc: month,
    billingMode,
    monthlyUsdLimit: limit.monthlyUsdLimit,
    monthlyTokenLimit: limit.monthlyTokenLimit,
    warnThresholdPercent: limit.warnThresholdPercent,
    usedUsd: safeUsd,
    remainingUsd,
    usdUsedPercent,
    usedTokens: safeTokens,
    remainingTokens,
    tokenUsedPercent,
    status,
  };
}

export function buildMonthlyBudgets(
  userId: string,
  settings: UsageUserSettings,
  billingModes: Map<UsageProviderId, UsageBillingMode>,
  now: number,
  offsetMinutes = 0,
): UsageBudgetStatus[] {
  const { month, startMs } = localMonthBounds(now, offsetMinutes);
  const monthlyRows = listLedgerRowsForUser(userId, { sinceMs: startMs });

  let globalUsd = 0;
  let globalTokens = 0;
  const usdByProvider = new Map<UsageProviderId, number>();
  const tokensByProvider = new Map<UsageProviderId, number>();
  const activeModes = new Set<UsageBillingMode>();

  for (const row of monthlyRows) {
    const rowUsd =
      row.costSource === "native"
        ? (row.nativeCostUsd ?? 0)
        : row.costSource === "estimated"
          ? (row.estimatedCostUsd ?? 0)
          : 0;
    globalUsd += rowUsd;
    globalTokens += row.totalTokens;
    usdByProvider.set(row.provider, (usdByProvider.get(row.provider) ?? 0) + rowUsd);
    tokensByProvider.set(row.provider, (tokensByProvider.get(row.provider) ?? 0) + row.totalTokens);
    activeModes.add(billingModes.get(row.provider) ?? "api");
  }

  const globalMode: UsageBillingMode | "mixed" =
    activeModes.size > 1 ? "mixed" : ([...activeModes][0] ?? "api");

  const budgets: UsageBudgetStatus[] = [
    buildBudgetStatus("global", month, globalMode, settings.budgets.global, globalUsd, globalTokens),
  ];

  const alwaysIncluded = new Set<UsageProviderId>(ALWAYS_BUDGET_PROVIDERS);
  for (const provider of USAGE_PROVIDERS) {
    const configured = settings.budgets.byProvider[provider];
    const usedUsd = usdByProvider.get(provider) ?? 0;
    const usedTokens = tokensByProvider.get(provider) ?? 0;
    if (!alwaysIncluded.has(provider) && !configured && usedTokens <= 0 && usedUsd <= 0) continue;
    budgets.push(
      buildBudgetStatus(
        provider,
        month,
        billingModes.get(provider) ?? "api",
        configured ?? defaultUsageBudgetLimit(),
        usedUsd,
        usedTokens,
      ),
    );
  }

  return budgets;
}

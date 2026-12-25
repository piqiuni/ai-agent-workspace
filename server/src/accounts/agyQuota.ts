import type { AgyCliQuotaGroup } from "../usage/subscriptionQuota.js";
import type {
  AgyAccountQuotaBucket,
  AgyQuotaGroupId,
  AgyQuotaGroupSummary,
} from "./types.js";

export function toMsTimestamp(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return null;
  return raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw);
}

function normalizePercentFraction(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  const pct = raw <= 1 && raw >= 0 ? raw * 100 : raw;
  return Math.min(100, Math.max(0, Math.round(pct * 10) / 10));
}

function classifyGroupKey(displayName: string, buckets: AgyAccountQuotaBucket[]): AgyQuotaGroupId {
  const lower = displayName.toLowerCase();
  if (lower.includes("claude") || lower.includes("gpt")) return "claude-gpt";
  if (buckets.some((b) => b.bucketId.toLowerCase().startsWith("3p"))) return "claude-gpt";
  return "gemini";
}

export function parseQuotaGroups(rawQuota: unknown): AgyQuotaGroupSummary[] {
  if (!rawQuota || typeof rawQuota !== "object") return [];
  const quotaObj = rawQuota as Record<string, unknown>;
  const rawGroups = Array.isArray(quotaObj.quota_groups) ? quotaObj.quota_groups : [];
  const groups: AgyQuotaGroupSummary[] = [];

  for (const item of rawGroups) {
    if (!item || typeof item !== "object") continue;
    const group = item as Record<string, unknown>;
    const displayName =
      typeof group.display_name === "string" && group.display_name.trim()
        ? group.display_name.trim()
        : "Quota Group";
    const rawBuckets = Array.isArray(group.buckets) ? group.buckets : [];
    const buckets: AgyAccountQuotaBucket[] = rawBuckets
      .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === "object"))
      .map((b) => ({
        bucketId: typeof b.bucket_id === "string" ? b.bucket_id : "",
        window: typeof b.window === "string" ? b.window : "",
        remainingPercent: normalizePercentFraction(b.remaining_fraction),
        resetsAt:
          typeof b.reset_time === "string" && b.reset_time.trim() ? b.reset_time.trim() : null,
        observedAt: toMsTimestamp(b.observed_at),
      }));
    const validRemainings = buckets
      .map((b) => b.remainingPercent)
      .filter((v): v is number => v !== null);
    groups.push({
      groupKey: classifyGroupKey(displayName, buckets),
      displayName,
      minRemainingPercent: validRemainings.length > 0 ? Math.min(...validRemainings) : null,
      buckets,
    });
  }

  if (groups.length === 0 && Array.isArray(quotaObj.models)) {
    const modelRemainings = (quotaObj.models as unknown[])
      .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object"))
      .map((m) => normalizePercentFraction(m.percentage ?? m.remaining_fraction))
      .filter((v): v is number => v !== null);
    if (modelRemainings.length > 0) {
      groups.push({
        groupKey: "gemini",
        displayName: "Gemini Models",
        minRemainingPercent: Math.min(...modelRemainings),
        buckets: [],
      });
    }
  }
  return groups;
}

export function mergeCliGroupsIntoRawQuota(
  existingQuota: unknown,
  liveGroups: AgyCliQuotaGroup[],
  nowMs: number,
): Record<string, unknown> {
  const base =
    existingQuota && typeof existingQuota === "object" && !Array.isArray(existingQuota)
      ? ({ ...(existingQuota as Record<string, unknown>) } as Record<string, unknown>)
      : {};
  const mappedGroups = liveGroups.map((group) => ({
    display_name: group.groupName,
    buckets: group.buckets.map((bucket) => ({
      bucket_id: bucket.bucketId ?? "",
      window:
        bucket.windowMinutes === 10080
          ? "weekly"
          : bucket.windowMinutes === 300
            ? "5h"
            : (bucket.label ?? ""),
      remaining_fraction:
        bucket.remainingPercent !== null
          ? Math.round(Math.max(0, Math.min(1, bucket.remainingPercent / 100)) * 1000000) / 1000000
          : null,
      reset_time: bucket.resetsAt !== null ? new Date(bucket.resetsAt).toISOString() : "",
      observed_at: nowMs,
      display_name: bucket.label ?? "",
    })),
  }));
  return {
    ...base,
    last_updated: Math.floor(nowMs / 1000),
    quota_source: "agy-cli",
    quota_groups: mappedGroups,
  };
}

import { execFile, spawn } from "node:child_process";
import type { HostConfig, HostRow } from "../db/hosts.js";
import { resolveProviderBinary } from "../providerBinaries.js";
import type { CodexRateLimitWindow, CodexRateLimitsSnapshot } from "../sessions.js";
import {
  clearLocalQuotaSniffCache,
  readCachedSniff,
  readCachedSniffAsync,
  type SniffCacheEntry,
  type SubscriptionSniffOptions,
} from "./localQuotaSniff.js";
import { sanitizeUsageText } from "./pricing.js";
import type {
  UsageLedgerRecord,
  UsageProviderId,
  UsageQuotaItem,
  UsageQuotaProviderId,
  UsageQuotaUpsert,
  UsageQuotaWindowView,
  UsageSubscriptionWindowSummary,
} from "./types.js";

export { extractLatestRateLimitsFromLines, sniffCodexRolloutRateLimits } from "./codexRolloutSniff.js";
export type { CodexRolloutSniffDetails, CodexRolloutSniffOptions } from "./codexRolloutSniff.js";
export {
  sniffAgyLocalQuotaMeta,
  sniffClaudeLocalQuotaMeta,
} from "./localQuotaSniff.js";
export type {
  LocalQuotaMetaResult,
  SubscriptionSniffOptions,
} from "./localQuotaSniff.js";

const FIVE_HOURS_MS = 5 * 60 * 60_000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60_000;
const AGY_CLI_TIMEOUT_MS = 8_000;
const AGY_CLI_CACHE_TTL_MS = 60_000;
const AGY_CLI_MAX_BUFFER_BYTES = 1024 * 1024;
const AGY_CLI_SWR_WAIT_MS = 300;

export interface AgyCliQuotaGroup {
  limitId: string;
  groupName: string;
  limitName: string;
  primary: UsageQuotaWindowView | null;
  secondary: UsageQuotaWindowView | null;
  buckets: UsageQuotaWindowView[];
  sampledAt: number;
}
export interface ProbeAgyCliOptions {
  hostConfig?: HostConfig;
  binaryOverride?: string | null;
  now?: number;
  bypassCache?: boolean;
  staleWhileRevalidate?: boolean;
  waitMs?: number;
  signal?: AbortSignal;
  /** Test/diagnostic identity; the CLI itself always reads the current profile. */
  accountId?: string;
  /** Isolated home used to verify a saved account without switching the live one. */
  homeOverride?: string;
  runner?: (
    binary: string,
    args: string[],
    timeoutMs: number,
    env?: NodeJS.ProcessEnv,
    signal?: AbortSignal,
  ) => Promise<string>;
}
interface AgyCliCacheEntry { at: number; stdout: string; }

const agyCliCache = new Map<string, AgyCliCacheEntry>();
const agyCliInFlight = new Map<string, Promise<string | null>>();

export function clearSubscriptionQuotaCache(): void {
  clearLocalQuotaSniffCache();
  agyCliCache.clear();
  agyCliInFlight.clear();
}

function recordOf(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function nonEmptyStr(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

function parseTsMs(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) {
    return v < 100_000_000_000 ? Math.round(v * 1000) : Math.round(v);
  }
  if (typeof v !== "string" || !v.trim()) return null;
  const parsed = Date.parse(v);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
}

function hasQuotaWindows(s: CodexRateLimitsSnapshot | null): boolean {
  return Boolean(s && (s.primary?.usedPercent != null || s.secondary?.usedPercent != null));
}

export function computeQuotaProjection(params: {
  usedFraction: number;
  remainingFraction: number;
  windowMs: number;
  resetsAt: number | null;
  now: number;
}): { isResetting: boolean; projectedExhaustedAt: number | null } {
  const { usedFraction, remainingFraction, windowMs, resetsAt, now } = params;
  const isResetting = resetsAt !== null && resetsAt <= now;
  if (
    resetsAt === null ||
    isResetting ||
    !Number.isFinite(windowMs) ||
    windowMs <= 0 ||
    !Number.isFinite(usedFraction) ||
    !Number.isFinite(remainingFraction)
  ) {
    return { isResetting, projectedExhaustedAt: null };
  }
  const elapsedMs = now - (resetsAt - windowMs);
  const elapsedFraction = elapsedMs / windowMs;
  if (elapsedFraction > 0.05 && usedFraction > 0.05 && remainingFraction > 0) {
    const timeToExhaustionMs = elapsedMs * (remainingFraction / usedFraction);
    const projected = Math.round(now + timeToExhaustionMs);
    if (projected < resetsAt) {
      return { isResetting: false, projectedExhaustedAt: projected };
    }
  }
  return { isResetting: false, projectedExhaustedAt: null };
}

export function enrichQuotaWindowView(
  win: UsageQuotaWindowView | null,
  now: number,
  fallbackLabel?: string | null,
): UsageQuotaWindowView | null {
  if (!win) return null;
  const usedPct =
    win.usedPercent !== null && Number.isFinite(win.usedPercent)
      ? Math.min(100, Math.max(0, win.usedPercent))
      : win.remainingPercent !== null && Number.isFinite(win.remainingPercent)
        ? Math.min(100, Math.max(0, 100 - win.remainingPercent))
        : null;
  const remPct =
    win.remainingPercent !== null && Number.isFinite(win.remainingPercent)
      ? Math.min(100, Math.max(0, win.remainingPercent))
      : usedPct !== null
        ? Math.min(100, Math.max(0, 100 - usedPct))
        : null;
  const windowMs =
    win.windowMinutes !== null && Number.isFinite(win.windowMinutes) && win.windowMinutes > 0
      ? win.windowMinutes * 60_000
      : 0;
  const projection =
    usedPct !== null && remPct !== null
      ? computeQuotaProjection({
          usedFraction: usedPct / 100,
          remainingFraction: remPct / 100,
          windowMs,
          resetsAt: win.resetsAt,
          now,
        })
      : { isResetting: win.resetsAt !== null && win.resetsAt <= now, projectedExhaustedAt: null };
  return {
    ...win,
    isResetting: win.isResetting ?? projection.isResetting,
    projectedExhaustedAt: win.projectedExhaustedAt !== undefined ? win.projectedExhaustedAt : projection.projectedExhaustedAt,
    ...(fallbackLabel && !win.label ? { label: fallbackLabel } : {}),
  };
}

function normalizeAgyGroupMeta(rawName: string): { limitId: string; groupName: string; limitName: string } {
  const lower = rawName.toLowerCase();
  if (lower.includes("gemini") && !lower.includes("claude") && !lower.includes("gpt")) {
    return { limitId: "agy-gemini", groupName: "Gemini", limitName: "Antigravity · Gemini" };
  }
  if (lower.includes("claude") || lower.includes("gpt")) {
    return { limitId: "agy-3p", groupName: "Claude and GPT", limitName: "Antigravity · Claude and GPT" };
  }
  const stripped = rawName.replace(/\s+models?$/i, "").trim() || rawName;
  const slug = stripped.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "group";
  const groupName = sanitizeUsageText(stripped, 48) || "AGY";
  return { limitId: `agy-${slug}`, groupName, limitName: sanitizeUsageText(`Antigravity · ${groupName}`, 80) };
}

function parseAgyBucketWindow(rawWindow: string | null, bucketId: string | null): {
  windowMinutes: number | null;
  label: string;
  order: number;
} {
  const w = (rawWindow ?? "").toLowerCase();
  const idLower = (bucketId ?? "").toLowerCase();
  if (w === "weekly" || w === "7d" || idLower.endsWith("-weekly")) {
    return { windowMinutes: 10080, label: "Weekly", order: 0 };
  }
  if (w === "5h" || idLower.endsWith("-5h")) {
    return { windowMinutes: 300, label: "5h", order: 1 };
  }
  const match = w.match(/^(\d+)\s*([hdw])$/);
  if (match) {
    const qty = Number(match[1]);
    const unit = match[2];
    if (Number.isFinite(qty) && qty > 0) {
      const mins = unit === "w" ? qty * 10080 : unit === "d" ? qty * 1440 : qty * 60;
      return { windowMinutes: mins, label: rawWindow ?? w, order: 2 };
    }
  }
  return { windowMinutes: null, label: rawWindow || bucketId || "Window", order: 3 };
}

export function parseAgyCliUsageJson(rawStdout: string, now = Date.now()): AgyCliQuotaGroup[] {
  let root: Record<string, unknown> | null = null;
  try {
    root = recordOf(JSON.parse(rawStdout));
  } catch {
    return [];
  }
  if (!root) return [];
  const command = recordOf(root.command);
  const data = recordOf(command?.data ?? root.data) ?? root;
  const rawGroups = data.groups;
  if (!Array.isArray(rawGroups)) return [];

  const groups: AgyCliQuotaGroup[] = [];
  for (const item of rawGroups) {
    const groupObj = recordOf(item);
    if (!groupObj || !Array.isArray(groupObj.buckets)) continue;
    const rawName = nonEmptyStr(groupObj.name) ?? "Antigravity";
    const meta = normalizeAgyGroupMeta(rawName);
    const parsedBuckets: Array<{ order: number; view: UsageQuotaWindowView }> = [];

    for (const rawBucket of groupObj.buckets) {
      const b = recordOf(rawBucket);
      if (!b) continue;
      const remRaw = Number(b.remaining_fraction ?? b.remainingFraction);
      if (!Number.isFinite(remRaw)) continue;
      const remainingFraction = Math.min(1, Math.max(0, remRaw));
      const usedFraction = Math.min(1, Math.max(0, 1 - remainingFraction));
      const usedPercent = Math.round(usedFraction * 100);
      const remainingPercent = Math.max(0, Math.min(100, 100 - usedPercent));
      const bucketId = nonEmptyStr(b.id);
      const { windowMinutes, label, order } = parseAgyBucketWindow(nonEmptyStr(b.window), bucketId);
      const resetsAt = parseTsMs(b.reset_time ?? b.resetTime ?? b.resets_at ?? b.resetsAt);
      const windowMs = windowMinutes ? windowMinutes * 60_000 : 0;
      const { isResetting, projectedExhaustedAt } = computeQuotaProjection({
        usedFraction,
        remainingFraction,
        windowMs,
        resetsAt,
        now,
      });
      parsedBuckets.push({
        order,
        view: {
          usedPercent,
          remainingPercent,
          windowMinutes,
          resetsAt,
          isResetting,
          projectedExhaustedAt,
          bucketId,
          label,
        },
      });
    }

    if (parsedBuckets.length === 0) continue;
    parsedBuckets.sort((a, b) => a.order - b.order);
    const buckets = parsedBuckets.map((entry) => entry.view);
    const fiveHour = buckets.find((b) => b.windowMinutes === 300 || b.label === "5h") ?? null;
    const weekly = buckets.find((b) => b.windowMinutes === 10080 || b.label === "Weekly") ?? null;
    const primary = fiveHour ?? buckets[0] ?? null;
    const secondary = weekly ?? (buckets.length > 1 && buckets[1] !== primary ? buckets[1]! : null);
    groups.push({ ...meta, primary, secondary, buckets, sampledAt: now });
  }
  return groups;
}

function defaultAgyCliRunner(
  binary: string,
  args: string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      windowsHide: true,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    const finish = (err: Error | null, out = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve(out);
    };
    const onAbort = () => {
      try { child.kill(); } catch { /* ignore */ }
      const err = new Error("agy usage cancelled");
      err.name = "AbortError";
      finish(err);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      const err = new Error("agy usage timed out") as NodeJS.ErrnoException;
      err.code = "ETIMEDOUT";
      finish(err);
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      totalBytes += chunk.byteLength;
      if (totalBytes > AGY_CLI_MAX_BUFFER_BYTES) {
        try { child.kill(); } catch { /* ignore */ }
        finish(new Error("agy usage output exceeded buffer"));
        return;
      }
      chunks.push(chunk);
    });
    child.on("error", (err) => finish(err));
    child.on("close", (code) => {
      if (code !== 0) {
        finish(new Error(`agy usage exited with code ${code ?? "null"}`));
        return;
      }
      finish(null, Buffer.concat(chunks).toString("utf8"));
    });
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function settleAgyPending(
  pending: Promise<string | null>,
  waitMs: number,
  signal?: AbortSignal,
): Promise<{ settled: boolean; value: string | null }> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (settled: boolean, value: string | null) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ settled, value });
    };
    const onAbort = () => finish(false, null);
    const timer =
      Number.isFinite(waitMs)
        ? setTimeout(() => finish(false, null), Math.max(0, waitMs))
        : null;
    if (signal?.aborted) {
      finish(false, null);
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    pending.then(
      (value) => finish(true, value),
      () => finish(true, null),
    );
  });
}

export async function probeAgyCliSubscriptionQuota(
  options: ProbeAgyCliOptions = {},
): Promise<AgyCliQuotaGroup[]> {
  const now = options.now ?? Date.now();
  const hostConfig = options.hostConfig ?? ({ id: "local", name: "Local", kind: "local", enabled: true } as HostConfig);
  const binary = options.binaryOverride !== undefined
    ? (options.binaryOverride?.trim() || null)
    : resolveProviderBinary(hostConfig, "agy");
  if (!binary) return [];
  const cacheKey = options.homeOverride ? `${binary}\0${options.homeOverride}` : binary;
  const cached = agyCliCache.get(cacheKey);

  if (!options.bypassCache) {
    if (cached && now >= cached.at && now - cached.at < AGY_CLI_CACHE_TTL_MS) {
      return cached.stdout ? parseAgyCliUsageJson(cached.stdout, now) : [];
    }
  }

  let pending = !options.bypassCache ? agyCliInFlight.get(cacheKey) : undefined;
  if (!pending) {
    const cliArgs = options.homeOverride
      ? ["--no-server", "usage", "--json"]
      : ["usage", "--json"];
    const cliEnv = options.homeOverride
      ? { ...process.env, HOME: options.homeOverride, USERPROFILE: options.homeOverride }
      : process.env;
    const runner = options.runner ?? defaultAgyCliRunner;
    pending = runner(binary, cliArgs, AGY_CLI_TIMEOUT_MS, cliEnv, options.signal)
      .then((stdout) => {
        const trimmed = stdout.trim();
        const groups = trimmed ? parseAgyCliUsageJson(trimmed, Date.now()) : [];
        if (groups.length > 0) {
          agyCliCache.set(cacheKey, { at: options.now ?? Date.now(), stdout: trimmed });
          return trimmed;
        }
        return null;
      })
      .catch((error: unknown) => {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        const baseAt = options.now ?? Date.now();
        // Avoid repeated 8s hangs within a short window on missing binaries or transient timeouts.
        const penaltyAt = code === "ENOENT" ? baseAt : baseAt - (AGY_CLI_CACHE_TTL_MS - 15_000);
        const previous = agyCliCache.get(cacheKey);
        agyCliCache.set(cacheKey, {
          at: penaltyAt,
          stdout: previous?.stdout ?? "",
        });
        return null;
      })
      .finally(() => {
        if (agyCliInFlight.get(cacheKey) === pending) agyCliInFlight.delete(cacheKey);
      });
    if (!options.bypassCache) agyCliInFlight.set(cacheKey, pending);
  }

  if (!options.bypassCache && cached && options.staleWhileRevalidate) {
    void pending.catch(() => undefined);
    return cached.stdout ? parseAgyCliUsageJson(cached.stdout, now) : [];
  }
  if (options.staleWhileRevalidate || options.signal) {
    const result = await settleAgyPending(
      pending,
      options.staleWhileRevalidate
        ? options.waitMs ?? AGY_CLI_SWR_WAIT_MS
        : Number.POSITIVE_INFINITY,
      options.signal,
    );
    if (!result.settled) {
      void pending.catch(() => undefined);
      return cached?.stdout ? parseAgyCliUsageJson(cached.stdout, now) : [];
    }
    return result.value ? parseAgyCliUsageJson(result.value, now) : [];
  }
  const stdout = await pending;
  return stdout ? parseAgyCliUsageJson(stdout, now) : [];
}

function toCodexWindowFromView(win: UsageQuotaWindowView | null): CodexRateLimitWindow | null {
  if (!win) return null;
  return { usedPercent: win.usedPercent, windowMinutes: win.windowMinutes, resetsAt: win.resetsAt };
}

export function agyGroupsToQuotaUpserts(
  hostId: string,
  groups: readonly AgyCliQuotaGroup[],
): UsageQuotaUpsert[] {
  return groups.map((group) => ({
    hostId,
    provider: "agy",
    sampledAt: group.sampledAt,
    snapshot: {
      limitId: group.limitId,
      limitName: group.limitName,
      planType: null,
      primary: toCodexWindowFromView(group.primary),
      secondary: toCodexWindowFromView(group.secondary),
      credits: null,
      spendControlReached: null,
      sampledAt: group.sampledAt,
    },
  }));
}

export function computeProviderWindowUsage(
  rows: readonly UsageLedgerRecord[],
  provider: UsageQuotaProviderId,
  now: number,
): { tokens5h: number; sessions5h: number; tokens7d: number; sessions7d: number } {
  const cutoff5h = now - FIVE_HOURS_MS;
  const cutoff7d = now - SEVEN_DAYS_MS;
  let tokens5h = 0, sessions5h = 0, tokens7d = 0, sessions7d = 0;
  for (const row of rows) {
    if (row.provider !== provider || row.lastActivityAt < cutoff7d) continue;
    tokens7d += row.totalTokens;
    sessions7d += 1;
    if (row.lastActivityAt >= cutoff5h) { tokens5h += row.totalTokens; sessions5h += 1; }
  }
  return { tokens5h, sessions5h, tokens7d, sessions7d };
}

function windowToView(win: CodexRateLimitWindow | null, now: number): UsageQuotaWindowView | null {
  if (!win || (win.usedPercent === null && win.windowMinutes === null && win.resetsAt === null)) return null;
  const used = win.usedPercent === null ? null : Math.round(Math.min(100, Math.max(0, win.usedPercent)) * 100) / 100;
  return enrichQuotaWindowView(
    { usedPercent: used, remainingPercent: used === null ? null : Math.round(Math.min(100, Math.max(0, 100 - used)) * 100) / 100, windowMinutes: win.windowMinutes, resetsAt: win.resetsAt },
    now,
  );
}

function toQuotaItem(
  host: HostRow, provider: UsageQuotaProviderId, snapshot: CodexRateLimitsSnapshot, sampledAt: number,
  windowUsage: { tokens5h: number; sessions5h: number; tokens7d: number; sessions7d: number },
  detectionSource: "rollout-rate-limits" | "local-cache" | "local-window" | "agy-cli",
  now: number,
): UsageQuotaItem {
  return {
    source: "native-rate-limit", hostId: host.id, hostName: sanitizeUsageText(host.config.name, 80) || host.id,
    provider, limitId: snapshot.limitId || provider,
    limitName: snapshot.limitName ? sanitizeUsageText(snapshot.limitName, 80) : null,
    planType: snapshot.planType ? sanitizeUsageText(snapshot.planType, 64) : null,
    primary: windowToView(snapshot.primary, now), secondary: windowToView(snapshot.secondary, now),
    credits: snapshot.credits, spendControlReached: snapshot.spendControlReached,
    sampledAt: snapshot.sampledAt ?? sampledAt, windowUsage, detectionSource,
  };
}

function agyGroupToQuotaItem(
  host: HostRow,
  group: AgyCliQuotaGroup,
  windowUsage: { tokens5h: number; sessions5h: number; tokens7d: number; sessions7d: number },
): UsageQuotaItem {
  return {
    source: "native-rate-limit",
    hostId: host.id,
    hostName: sanitizeUsageText(host.config.name, 80) || host.id,
    provider: "agy",
    limitId: group.limitId,
    limitName: group.limitName,
    planType: null,
    primary: group.primary,
    secondary: group.secondary,
    buckets: group.buckets,
    credits: null,
    spendControlReached: null,
    sampledAt: group.sampledAt,
    windowUsage,
    detectionSource: "agy-cli",
  };
}

export function collectLocalSubscriptionQuotaUpserts(
  host: HostRow,
  options: SubscriptionSniffOptions = {},
): UsageQuotaUpsert[] {
  const now = options.now ?? Date.now();
  return quotaUpsertsFromSniff(host, readCachedSniff(host, now, options), now);
}

export async function collectLocalSubscriptionQuotaUpsertsAsync(
  host: HostRow,
  options: SubscriptionSniffOptions = {},
): Promise<UsageQuotaUpsert[]> {
  const now = options.now ?? Date.now();
  const sniffed = await readCachedSniffAsync(host, now, options);
  return quotaUpsertsFromSniff(host, sniffed, now);
}

function quotaUpsertsFromSniff(
  host: HostRow,
  sniffed: SniffCacheEntry,
  now: number,
): UsageQuotaUpsert[] {
  const out: UsageQuotaUpsert[] = [];
  if (sniffed.codex) {
    out.push({
      hostId: host.id,
      provider: "codex",
      snapshot: sniffed.codex,
      sampledAt: sniffed.codex.sampledAt ?? now,
    });
  }
  if (sniffed.agy?.hasWindows) {
    out.push({
      hostId: host.id,
      provider: "agy",
      snapshot: sniffed.agy.snapshot,
      sampledAt: sniffed.agy.sampledAt,
    });
  }
  if (sniffed.claude?.hasWindows) {
    out.push({
      hostId: host.id,
      provider: "claude-code",
      snapshot: sniffed.claude.snapshot,
      sampledAt: sniffed.claude.sampledAt,
    });
  }
  return out;
}

function hydrateQuotaItem(
  item: UsageQuotaItem,
  usageByProvider: Record<UsageQuotaProviderId, { tokens5h: number; sessions5h: number; tokens7d: number; sessions7d: number }>,
  now: number,
): UsageQuotaItem {
  const primary = enrichQuotaWindowView(item.primary, now, item.provider === "agy" ? "5h" : null);
  const secondary = enrichQuotaWindowView(item.secondary, now, item.provider === "agy" ? "Weekly" : null);
  const isAgyCli = item.provider === "agy" && (item.limitId.startsWith("agy-") || item.detectionSource === "agy-cli");
  const buckets = item.buckets
    ? item.buckets.map((b) => enrichQuotaWindowView(b, now)).filter((b): b is UsageQuotaWindowView => Boolean(b))
    : isAgyCli
      ? [secondary, primary].filter((b): b is UsageQuotaWindowView => Boolean(b))
      : undefined;
  return {
    ...item,
    primary,
    secondary,
    ...(buckets ? { buckets } : {}),
    windowUsage: item.windowUsage ?? usageByProvider[item.provider],
    ...(isAgyCli && !item.detectionSource ? { detectionSource: "agy-cli" as const } : {}),
  };
}

const PROVIDER_ORDER: Record<UsageQuotaProviderId, number> = { codex: 0, "claude-code": 1, agy: 2 };

export interface EnrichQuotasParams {
  localHost: HostRow | null;
  existingQuotas: UsageQuotaItem[];
  ledgerRows: readonly UsageLedgerRecord[];
  providerFilter?: UsageProviderId | null;
  now: number;
  options?: SubscriptionSniffOptions;
  bypassCache?: boolean;
  agyCliGroups?: readonly AgyCliQuotaGroup[];
}

export function enrichQuotasWithLocalSubscriptions(
  params: EnrichQuotasParams,
): { quotas: UsageQuotaItem[]; subscriptionWindows: UsageSubscriptionWindowSummary[] } {
  const { localHost, now, options, bypassCache } = params;
  const sniffed = localHost
    ? readCachedSniff(localHost, now, options, bypassCache ?? options?.bypassCache)
    : null;
  return buildEnrichedQuotas(params, sniffed);
}

export async function enrichQuotasWithLocalSubscriptionsAsync(
  params: EnrichQuotasParams,
): Promise<{ quotas: UsageQuotaItem[]; subscriptionWindows: UsageSubscriptionWindowSummary[] }> {
  const { localHost, now, options, bypassCache } = params;
  const sniffed = localHost
    ? await readCachedSniffAsync(localHost, now, {
        ...options,
        bypassCache: bypassCache ?? options?.bypassCache,
      })
    : null;
  return buildEnrichedQuotas(params, sniffed);
}

export {
  clearLocalQuotaSniffCache,
  readCachedSniff,
  readCachedSniffAsync,
  type SniffCacheEntry,
};

export function buildEnrichedQuotas(
  params: EnrichQuotasParams,
  sniffed: SniffCacheEntry | null,
): { quotas: UsageQuotaItem[]; subscriptionWindows: UsageSubscriptionWindowSummary[] } {
  const { localHost, existingQuotas, ledgerRows, providerFilter, now, agyCliGroups } = params;
  const usageByProvider = {
    codex: computeProviderWindowUsage(ledgerRows, "codex", now),
    agy: computeProviderWindowUsage(ledgerRows, "agy", now),
    "claude-code": computeProviderWindowUsage(ledgerRows, "claude-code", now),
  };
  const quotas: UsageQuotaItem[] = existingQuotas.map((item) => hydrateQuotaItem(item, usageByProvider, now));
  const subscriptionWindows: UsageSubscriptionWindowSummary[] = [];
  const targetProviders: UsageQuotaProviderId[] = providerFilter
    ? (providerFilter === "delegation" ? [] : [providerFilter])
    : ["codex", "claude-code", "agy"];

  if (localHost && agyCliGroups && agyCliGroups.length > 0 && (!providerFilter || providerFilter === "agy")) {
    for (const group of agyCliGroups) {
      const nextItem = agyGroupToQuotaItem(localHost, group, usageByProvider.agy);
      const existingIdx = quotas.findIndex(
        (q) => q.hostId === localHost.id && q.provider === "agy" && q.limitId === group.limitId,
      );
      if (existingIdx >= 0) quotas[existingIdx] = nextItem;
      else quotas.push(nextItem);
    }
  }

  for (const provider of targetProviders) {
    const winUsage = usageByProvider[provider];
    const idx = localHost ? quotas.findIndex((q) => q.hostId === localHost.id && q.provider === provider) : -1;
    const existing = idx >= 0 ? quotas[idx]! : quotas.find((q) => q.provider === provider) ?? null;

    if (provider === "codex" && localHost && sniffed?.codex && hasQuotaWindows(sniffed.codex)) {
      const hasExistingWin = Boolean(existing?.primary || existing?.secondary);
      const sniffNewer = (sniffed.codex.sampledAt ?? 0) > (existing?.sampledAt ?? 0);
      if (!existing || !hasExistingWin || sniffNewer) {
        const nextItem = toQuotaItem(localHost, "codex", sniffed.codex, now, winUsage, "rollout-rate-limits", now);
        if (idx >= 0) quotas[idx] = nextItem; else quotas.push(nextItem);
      }
    }

    const meta = provider === "agy" ? sniffed?.agy : provider === "claude-code" ? sniffed?.claude : null;
    if (localHost && meta?.hasWindows && !existing) {
      quotas.push(toQuotaItem(localHost, provider, meta.snapshot, meta.sampledAt, winUsage, "local-cache", now));
    }

    const activeQuota = quotas.find((q) => q.provider === provider) ?? null;
    const planType = activeQuota?.planType ?? meta?.snapshot.planType ?? null;
    const primary = activeQuota?.primary ?? (meta ? windowToView(meta.snapshot.primary, now) : null);
    const secondary = activeQuota?.secondary ?? (meta ? windowToView(meta.snapshot.secondary, now) : null);
    const codexNoQuota =
      provider === "codex" &&
      !primary &&
      !secondary &&
      (Boolean(sniffed?.codexSawNullLimits) || winUsage.sessions7d > 0 || winUsage.tokens7d > 0 || Boolean(activeQuota));
    if (activeQuota || planType || winUsage.sessions7d > 0 || winUsage.tokens7d > 0 || codexNoQuota) {
      subscriptionWindows.push({
        provider,
        planType,
        detectionSource:
          activeQuota?.detectionSource ??
          (provider === "codex" && primary ? "rollout-rate-limits" : meta?.hasWindows ? "local-cache" : "local-window"),
        ...winUsage,
        primary,
        secondary,
        sampledAt: activeQuota?.sampledAt ?? meta?.sampledAt ?? now,
        ...(codexNoQuota ? { noQuotaReason: "api-key-direct" as const } : {}),
      });
    }
  }

  quotas.sort((a, b) => {
    const pDiff = (PROVIDER_ORDER[a.provider] ?? 9) - (PROVIDER_ORDER[b.provider] ?? 9);
    if (pDiff !== 0) return pDiff;
    return b.sampledAt - a.sampledAt;
  });
  return { quotas, subscriptionWindows };
}

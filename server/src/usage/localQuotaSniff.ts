import { parseJsonStripBom } from "../jsonBom.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HostRow } from "../db/hosts.js";
import { parseCodexRateLimits } from "../rollout.js";
import type { CodexRateLimitsSnapshot } from "../sessions.js";
import {
  sniffCodexRolloutDetails,
  sniffCodexRolloutDetailsAsync,
} from "./codexRolloutSniff.js";
import { sanitizeUsageText } from "./pricing.js";

const MAX_JSON_FILE_BYTES = 512 * 1024;
const SNIFF_CACHE_TTL_MS = 30_000;
const SNIFF_COLD_WAIT_MS = 250;
const SNIFF_TIMEOUT_MS = 1_200;
const SNIFF_RETRY_MS = 5_000;

export interface SubscriptionSniffOptions {
  codexHome?: string;
  agyHome?: string;
  claudeHome?: string;
  maxFiles?: number;
  maxTailBytes?: number;
  maxWalkEntries?: number;
  now?: number;
  timeoutMs?: number;
  waitMs?: number;
  allowStale?: boolean;
  bypassCache?: boolean;
  signal?: AbortSignal;
}

export interface LocalQuotaMetaResult {
  snapshot: CodexRateLimitsSnapshot;
  sampledAt: number;
  hasWindows: boolean;
}

export interface SniffCacheEntry {
  at: number;
  codex: CodexRateLimitsSnapshot | null;
  codexSawNullLimits: boolean;
  agy: LocalQuotaMetaResult | null;
  claude: LocalQuotaMetaResult | null;
  timedOut?: boolean;
}

const sniffCache = new Map<string, SniffCacheEntry>();
const sniffInFlight = new Map<string, Promise<SniffCacheEntry>>();

export function clearLocalQuotaSniffCache(): void {
  sniffCache.clear();
  sniffInFlight.clear();
}

function expandHome(rawPath: string): string {
  if (rawPath === "~") return os.homedir();
  return rawPath.startsWith("~/") || rawPath.startsWith("~\\")
    ? path.join(os.homedir(), rawPath.slice(2))
    : rawPath;
}

function recordOf(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function nonEmptyStr(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

function normalizeWin(
  win: CodexRateLimitsSnapshot["primary"],
  defaultMins: number,
): CodexRateLimitsSnapshot["primary"] {
  if (!win || (win.usedPercent === null && win.windowMinutes === null && win.resetsAt === null)) {
    return null;
  }
  return {
    ...win,
    windowMinutes: win.windowMinutes ?? (win.usedPercent !== null ? defaultMins : null),
  };
}

function normalizeSnap(s: CodexRateLimitsSnapshot): CodexRateLimitsSnapshot {
  return {
    ...s,
    primary: normalizeWin(s.primary, 300),
    secondary: normalizeWin(s.secondary, 10080),
  };
}

function hasQuotaWindows(s: CodexRateLimitsSnapshot | null): boolean {
  return Boolean(s && (s.primary?.usedPercent != null || s.secondary?.usedPercent != null));
}

function readSafeJsonFile(
  filePath: string,
): { data: Record<string, unknown>; mtimeMs: number } | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_JSON_FILE_BYTES) return null;
    const obj = recordOf(parseJsonStripBom(fs.readFileSync(filePath, "utf8")));
    return obj ? { data: obj, mtimeMs: Math.round(stat.mtimeMs) } : null;
  } catch {
    return null;
  }
}

function extractLocalQuotaFromFiles(
  baseDir: string,
  relPaths: readonly string[],
  defaultLimitId: string,
  now: number,
): LocalQuotaMetaResult | null {
  let detectedPlan: string | null = null;
  let detectedAt = now;
  for (const rel of relPaths) {
    const file = readSafeJsonFile(path.join(baseDir, rel));
    if (!file) continue;
    const obj = file.data;
    const nested =
      recordOf(obj.rate_limits) ??
      recordOf(obj.rateLimits) ??
      recordOf(obj.quota) ??
      (obj.primary || obj.secondary ? obj : null);
    const plan =
      nonEmptyStr(obj.plan_type ?? obj.planType ?? obj.subscriptionType ?? obj.plan ?? obj.tier) ??
      nonEmptyStr(nested?.plan_type ?? nested?.planType ?? nested?.plan);
    if (plan && !detectedPlan) {
      detectedPlan = sanitizeUsageText(plan, 48);
      detectedAt = file.mtimeMs;
    }
    if (nested) {
      const parsed = parseCodexRateLimits(
        {
          ...nested,
          limit_id: nonEmptyStr(nested.limit_id ?? nested.limitId) ?? defaultLimitId,
          plan_type: plan ?? detectedPlan ?? undefined,
        },
        file.mtimeMs,
      );
      if (parsed && hasQuotaWindows(parsed)) {
        return { snapshot: normalizeSnap(parsed), sampledAt: file.mtimeMs, hasWindows: true };
      }
    }
  }
  if (!detectedPlan) return null;
  return {
    snapshot: {
      limitId: defaultLimitId,
      limitName: null,
      planType: detectedPlan,
      primary: null,
      secondary: null,
      credits: null,
      spendControlReached: null,
      sampledAt: detectedAt,
    },
    sampledAt: detectedAt,
    hasWindows: false,
  };
}

export function sniffAgyLocalQuotaMeta(
  options: { agyHome?: string; now?: number } = {},
): LocalQuotaMetaResult | null {
  const agyHome = expandHome(
    options.agyHome?.trim() || process.env.AGY_HOME?.trim() || "~/.gemini/antigravity-cli",
  );
  return extractLocalQuotaFromFiles(
    agyHome,
    ["cache/quota.json", "cache/rate_limits.json", "quota.json", "settings.json"],
    "agy",
    options.now ?? Date.now(),
  );
}

export function sniffClaudeLocalQuotaMeta(
  options: { claudeHome?: string; now?: number } = {},
): LocalQuotaMetaResult | null {
  const claudeHome = expandHome(
    options.claudeHome?.trim() || process.env.CLAUDE_HOME?.trim() || "~/.claude",
  );
  return extractLocalQuotaFromFiles(
    claudeHome,
    [
      "cache/quota.json",
      "cache/rate_limits.json",
      "quota.json",
      "stats-cache.json",
      "settings.json",
    ],
    "claude-code",
    options.now ?? Date.now(),
  );
}

function sniffCacheKey(host: HostRow, options: SubscriptionSniffOptions): string {
  return `${host.id}:${options.codexHome ?? host.config.codexHome ?? ""}:${options.agyHome ?? ""}:${options.claudeHome ?? ""}`;
}

function emptySniffEntry(now: number, timedOut = false): SniffCacheEntry {
  return {
    at: now,
    codex: null,
    codexSawNullLimits: false,
    agy: null,
    claude: null,
    timedOut,
  };
}

export function readCachedSniff(
  host: HostRow,
  now: number,
  options: SubscriptionSniffOptions = {},
  bypassCache = Boolean(options.bypassCache),
): SniffCacheEntry {
  const key = sniffCacheKey(host, options);
  const cached = sniffCache.get(key);
  if (!bypassCache && cached && now >= cached.at && now - cached.at < SNIFF_CACHE_TTL_MS) {
    return cached;
  }
  const codexDetails = sniffCodexRolloutDetails({
    codexHome: options.codexHome ?? host.config.codexHome,
    maxFiles: options.maxFiles,
    maxTailBytes: options.maxTailBytes,
    maxWalkEntries: options.maxWalkEntries,
    now,
  });
  const entry: SniffCacheEntry = {
    at: now,
    codex: codexDetails.snapshot,
    codexSawNullLimits: codexDetails.sawNullLimits,
    agy: sniffAgyLocalQuotaMeta({ agyHome: options.agyHome, now }),
    claude: sniffClaudeLocalQuotaMeta({ claudeHome: options.claudeHome, now }),
    timedOut: false,
  };
  sniffCache.set(key, entry);
  return entry;
}

async function refreshCachedSniff(
  host: HostRow,
  now: number,
  options: SubscriptionSniffOptions,
): Promise<SniffCacheEntry> {
  const key = sniffCacheKey(host, options);
  if (!options.bypassCache) {
    const pending = sniffInFlight.get(key);
    if (pending) return pending;
  }
  const previous = sniffCache.get(key);
  const task = (async () => {
    let details;
    try {
      details = await sniffCodexRolloutDetailsAsync({
        codexHome: options.codexHome ?? host.config.codexHome,
        maxFiles: options.maxFiles,
        maxTailBytes: options.maxTailBytes,
        maxWalkEntries: options.maxWalkEntries,
        now,
        timeoutMs: options.timeoutMs ?? SNIFF_TIMEOUT_MS,
        signal: options.signal,
      });
    } catch {
      details = {
        snapshot: null,
        sawNullLimits: false,
        timedOut: true,
        entriesScanned: 0,
        filesInspected: 0,
      };
    }
    const keepPrevious = Boolean(details.timedOut && previous);
    const entry: SniffCacheEntry =
      keepPrevious && previous
        ? { ...previous, at: now, timedOut: true }
        : {
            at: details.timedOut
              ? now - (SNIFF_CACHE_TTL_MS - SNIFF_RETRY_MS)
              : now,
            codex: details.snapshot,
            codexSawNullLimits: details.sawNullLimits,
            agy: sniffAgyLocalQuotaMeta({ agyHome: options.agyHome, now }),
            claude: sniffClaudeLocalQuotaMeta({ claudeHome: options.claudeHome, now }),
            timedOut: details.timedOut,
          };
    sniffCache.set(key, entry);
    return entry;
  })().finally(() => {
    if (sniffInFlight.get(key) === task) sniffInFlight.delete(key);
  });
  if (!options.bypassCache) sniffInFlight.set(key, task);
  return task;
}

function waitWithin<T>(
  promise: Promise<T>,
  waitMs: number,
): Promise<{ settled: true; value: T } | { settled: false }> {
  if (waitMs <= 0) return Promise.resolve({ settled: false });
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve({ settled: false });
    }, waitMs);
    promise.then(
      (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ settled: true, value });
      },
      () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ settled: false });
      },
    );
  });
}

export async function readCachedSniffAsync(
  host: HostRow,
  now: number,
  options: SubscriptionSniffOptions = {},
): Promise<SniffCacheEntry> {
  const key = sniffCacheKey(host, options);
  const cached = sniffCache.get(key);
  const fresh =
    !options.bypassCache &&
    cached &&
    now >= cached.at &&
    now - cached.at < SNIFF_CACHE_TTL_MS;
  if (fresh && cached) return cached;

  const pending = refreshCachedSniff(host, now, options);
  if (!options.bypassCache && cached && options.allowStale !== false) {
    void pending.catch(() => undefined);
    return cached;
  }
  const waitMs =
    options.waitMs ??
    (options.allowStale === false ? SNIFF_TIMEOUT_MS : SNIFF_COLD_WAIT_MS);
  const result = await waitWithin(pending, waitMs);
  if (result.settled) return result.value;
  void pending.catch(() => undefined);
  return cached ?? emptySniffEntry(now, true);
}

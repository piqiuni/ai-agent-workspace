import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HostRow } from "../db/hosts.js";
import { parseCodexRateLimits } from "../rollout.js";
import type { CodexRateLimitWindow, CodexRateLimitsSnapshot } from "../sessions.js";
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

const FIVE_HOURS_MS = 5 * 60 * 60_000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_MAX_FILES = 25;
const DEFAULT_MAX_TAIL_BYTES = 256 * 1024;
const MAX_JSON_FILE_BYTES = 512 * 1024;
const MAX_WALK_DEPTH = 4;
const SNIFF_CACHE_TTL_MS = 30_000;

export interface SubscriptionSniffOptions { codexHome?: string; agyHome?: string; claudeHome?: string; maxFiles?: number; maxTailBytes?: number; now?: number; }
export interface LocalQuotaMetaResult { snapshot: CodexRateLimitsSnapshot; sampledAt: number; hasWindows: boolean; }
interface SniffCacheEntry { at: number; codex: CodexRateLimitsSnapshot | null; agy: LocalQuotaMetaResult | null; claude: LocalQuotaMetaResult | null; }

const sniffCache = new Map<string, SniffCacheEntry>();
export function clearSubscriptionQuotaCache(): void { sniffCache.clear(); }

function expandHome(rawPath: string): string {
  if (rawPath === "~") return os.homedir();
  return rawPath.startsWith("~/") || rawPath.startsWith("~\\") ? path.join(os.homedir(), rawPath.slice(2)) : rawPath;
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

function normalizeWin(win: CodexRateLimitWindow | null, defaultMins: number): CodexRateLimitWindow | null {
  if (!win || (win.usedPercent === null && win.windowMinutes === null && win.resetsAt === null)) return null;
  return {
    usedPercent: win.usedPercent,
    windowMinutes: win.windowMinutes ?? (win.usedPercent !== null ? defaultMins : null),
    resetsAt: win.resetsAt,
  };
}

function normalizeSnap(s: CodexRateLimitsSnapshot): CodexRateLimitsSnapshot {
  return { ...s, primary: normalizeWin(s.primary, 300), secondary: normalizeWin(s.secondary, 10080) };
}

function hasQuotaWindows(s: CodexRateLimitsSnapshot | null): boolean {
  return Boolean(s && (s.primary?.usedPercent != null || s.secondary?.usedPercent != null));
}

function walkCodexRollouts(rootDir: string): Array<{ filePath: string; mtimeMs: number }> {
  const results: Array<{ filePath: string; mtimeMs: number }> = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_WALK_DEPTH || results.length >= 2000) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(fullPath, depth + 1);
      else if (entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(".jsonl")) {
        try { results.push({ filePath: fullPath, mtimeMs: fs.statSync(fullPath).mtimeMs }); } catch { /* skip */ }
      }
    }
  };
  walk(rootDir, 0);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

function readTailLines(filePath: string, maxTailBytes: number): string[] {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const size = fs.fstatSync(fd).size;
    if (size <= 0) return [];
    const bytesToRead = Math.min(size, maxTailBytes);
    const startOffset = Math.max(0, size - bytesToRead);
    const buf = Buffer.allocUnsafe(bytesToRead);
    const read = fs.readSync(fd, buf, 0, bytesToRead, startOffset);
    const lines = buf.subarray(0, read).toString("utf8").split(/\r?\n/);
    if (startOffset > 0 && lines.length > 0) lines.shift();
    return lines;
  } catch { return []; } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

export function extractLatestRateLimitsFromLines(
  lines: readonly string[],
  fallbackSampledAt: number,
): CodexRateLimitsSnapshot | null {
  let fallbackMeta: CodexRateLimitsSnapshot | null = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim();
    if (!line || line[0] !== "{" || !line.includes("rate_limits")) continue;
    let record: Record<string, unknown> | null = null;
    try { record = recordOf(JSON.parse(line)); } catch { continue; }
    if (!record) continue;
    const payload = recordOf(record.payload);
    const rawLimits = payload?.rate_limits ?? record.rate_limits;
    if (!rawLimits) continue;
    const sampledAt = parseTsMs(record.timestamp) ?? parseTsMs(payload?.timestamp) ?? fallbackSampledAt;
    const parsedLimits = parseCodexRateLimits(rawLimits, sampledAt);
    if (!parsedLimits) continue;
    const normalized = normalizeSnap(parsedLimits);
    if (hasQuotaWindows(normalized)) return normalized;
    if (!fallbackMeta) fallbackMeta = normalized;
  }
  return fallbackMeta;
}

/** Zero-token, zero-network read-only sniff of Codex `rate_limits` from local rollouts. */
export function sniffCodexRolloutRateLimits(
  options: { codexHome?: string; maxFiles?: number; maxTailBytes?: number; now?: number } = {},
): CodexRateLimitsSnapshot | null {
  const codexHome = expandHome(options.codexHome?.trim() || process.env.CODEX_HOME?.trim() || "~/.codex");
  const files = walkCodexRollouts(path.join(codexHome, "sessions"));
  if (files.length === 0) return null;
  const limit = Math.max(1, options.maxFiles ?? DEFAULT_MAX_FILES);
  const tailBytes = Math.max(4096, options.maxTailBytes ?? DEFAULT_MAX_TAIL_BYTES);
  let fallbackMeta: CodexRateLimitsSnapshot | null = null;
  for (const file of files.slice(0, limit)) {
    const found = extractLatestRateLimitsFromLines(readTailLines(file.filePath, tailBytes), Math.round(file.mtimeMs));
    if (!found) continue;
    if (hasQuotaWindows(found)) return found;
    if (!fallbackMeta) fallbackMeta = found;
  }
  return fallbackMeta;
}

function readSafeJsonFile(filePath: string): { data: Record<string, unknown>; mtimeMs: number } | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_JSON_FILE_BYTES) return null;
    const obj = recordOf(JSON.parse(fs.readFileSync(filePath, "utf8")));
    return obj ? { data: obj, mtimeMs: Math.round(stat.mtimeMs) } : null;
  } catch { return null; }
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
    const nested = recordOf(obj.rate_limits) ?? recordOf(obj.rateLimits) ?? recordOf(obj.quota)
      ?? (obj.primary || obj.secondary ? obj : null);
    const plan =
      nonEmptyStr(obj.plan_type ?? obj.planType ?? obj.subscriptionType ?? obj.plan ?? obj.tier) ??
      nonEmptyStr(nested?.plan_type ?? nested?.planType ?? nested?.plan);
    if (plan && !detectedPlan) { detectedPlan = sanitizeUsageText(plan, 48); detectedAt = file.mtimeMs; }
    if (nested) {
      const parsed = parseCodexRateLimits(
        { ...nested, limit_id: nonEmptyStr(nested.limit_id ?? nested.limitId) ?? defaultLimitId, plan_type: plan ?? detectedPlan ?? undefined },
        file.mtimeMs,
      );
      if (parsed && hasQuotaWindows(parsed)) {
        return { snapshot: normalizeSnap(parsed), sampledAt: file.mtimeMs, hasWindows: true };
      }
    }
  }
  if (!detectedPlan) return null;
  return {
    snapshot: { limitId: defaultLimitId, limitName: null, planType: detectedPlan, primary: null, secondary: null, credits: null, spendControlReached: null, sampledAt: detectedAt },
    sampledAt: detectedAt,
    hasWindows: false,
  };
}

export function sniffAgyLocalQuotaMeta(options: { agyHome?: string; now?: number } = {}): LocalQuotaMetaResult | null {
  const agyHome = expandHome(options.agyHome?.trim() || process.env.AGY_HOME?.trim() || "~/.gemini/antigravity-cli");
  return extractLocalQuotaFromFiles(agyHome, ["cache/quota.json", "cache/rate_limits.json", "quota.json", "settings.json"], "agy", options.now ?? Date.now());
}

export function sniffClaudeLocalQuotaMeta(options: { claudeHome?: string; now?: number } = {}): LocalQuotaMetaResult | null {
  const claudeHome = expandHome(options.claudeHome?.trim() || process.env.CLAUDE_HOME?.trim() || "~/.claude");
  return extractLocalQuotaFromFiles(claudeHome, ["cache/quota.json", "cache/rate_limits.json", "quota.json", "stats-cache.json", "settings.json"], "claude-code", options.now ?? Date.now());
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

function windowToView(win: CodexRateLimitWindow | null): UsageQuotaWindowView | null {
  if (!win || (win.usedPercent === null && win.windowMinutes === null && win.resetsAt === null)) return null;
  const used = win.usedPercent === null ? null : Math.round(Math.min(100, Math.max(0, win.usedPercent)) * 100) / 100;
  return { usedPercent: used, remainingPercent: used === null ? null : Math.round(Math.min(100, Math.max(0, 100 - used)) * 100) / 100, windowMinutes: win.windowMinutes, resetsAt: win.resetsAt };
}

function toQuotaItem(
  host: HostRow, provider: UsageQuotaProviderId, snapshot: CodexRateLimitsSnapshot, sampledAt: number,
  windowUsage: { tokens5h: number; sessions5h: number; tokens7d: number; sessions7d: number },
  detectionSource: "rollout-rate-limits" | "local-cache" | "local-window",
): UsageQuotaItem {
  return {
    source: "native-rate-limit", hostId: host.id, hostName: sanitizeUsageText(host.config.name, 80) || host.id,
    provider, limitId: snapshot.limitId || provider,
    limitName: snapshot.limitName ? sanitizeUsageText(snapshot.limitName, 80) : null,
    planType: snapshot.planType ? sanitizeUsageText(snapshot.planType, 64) : null,
    primary: windowToView(snapshot.primary), secondary: windowToView(snapshot.secondary),
    credits: snapshot.credits, spendControlReached: snapshot.spendControlReached,
    sampledAt: snapshot.sampledAt ?? sampledAt, windowUsage, detectionSource,
  };
}

export function collectLocalSubscriptionQuotaUpserts(
  host: HostRow,
  options: SubscriptionSniffOptions = {},
): UsageQuotaUpsert[] {
  const now = options.now ?? Date.now();
  const out: UsageQuotaUpsert[] = [];
  const codex = sniffCodexRolloutRateLimits({ codexHome: options.codexHome ?? host.config.codexHome, maxFiles: options.maxFiles, maxTailBytes: options.maxTailBytes, now });
  if (codex) out.push({ hostId: host.id, provider: "codex", snapshot: codex, sampledAt: codex.sampledAt ?? now });
  const agy = sniffAgyLocalQuotaMeta({ agyHome: options.agyHome, now });
  if (agy?.hasWindows) out.push({ hostId: host.id, provider: "agy", snapshot: agy.snapshot, sampledAt: agy.sampledAt });
  const claude = sniffClaudeLocalQuotaMeta({ claudeHome: options.claudeHome, now });
  if (claude?.hasWindows) out.push({ hostId: host.id, provider: "claude-code", snapshot: claude.snapshot, sampledAt: claude.sampledAt });
  return out;
}

function readCachedSniff(host: HostRow, now: number, options: SubscriptionSniffOptions = {}, bypassCache = false): SniffCacheEntry {
  const key = `${host.id}:${options.codexHome ?? host.config.codexHome ?? ""}:${options.agyHome ?? ""}:${options.claudeHome ?? ""}`;
  const cached = sniffCache.get(key);
  if (!bypassCache && cached && now - cached.at < SNIFF_CACHE_TTL_MS) return cached;
  const entry: SniffCacheEntry = {
    at: now,
    codex: sniffCodexRolloutRateLimits({ codexHome: options.codexHome ?? host.config.codexHome, maxFiles: options.maxFiles, maxTailBytes: options.maxTailBytes, now }),
    agy: sniffAgyLocalQuotaMeta({ agyHome: options.agyHome, now }),
    claude: sniffClaudeLocalQuotaMeta({ claudeHome: options.claudeHome, now }),
  };
  sniffCache.set(key, entry);
  return entry;
}

export function enrichQuotasWithLocalSubscriptions(params: {
  localHost: HostRow | null;
  existingQuotas: UsageQuotaItem[];
  ledgerRows: readonly UsageLedgerRecord[];
  providerFilter?: UsageProviderId | null;
  now: number;
  options?: SubscriptionSniffOptions;
  bypassCache?: boolean;
}): { quotas: UsageQuotaItem[]; subscriptionWindows: UsageSubscriptionWindowSummary[] } {
  const { localHost, existingQuotas, ledgerRows, providerFilter, now, options, bypassCache } = params;
  const usageByProvider = {
    codex: computeProviderWindowUsage(ledgerRows, "codex", now),
    agy: computeProviderWindowUsage(ledgerRows, "agy", now),
    "claude-code": computeProviderWindowUsage(ledgerRows, "claude-code", now),
  };
  const quotas: UsageQuotaItem[] = existingQuotas.map((item) => ({
    ...item,
    windowUsage: item.windowUsage ?? usageByProvider[item.provider],
  }));
  const subscriptionWindows: UsageSubscriptionWindowSummary[] = [];
  const targetProviders: UsageQuotaProviderId[] = providerFilter
    ? (providerFilter === "delegation" ? [] : [providerFilter])
    : ["codex", "agy", "claude-code"];

  const sniffed = localHost ? readCachedSniff(localHost, now, options, bypassCache) : null;
  for (const provider of targetProviders) {
    const winUsage = usageByProvider[provider];
    const idx = localHost ? quotas.findIndex((q) => q.hostId === localHost.id && q.provider === provider) : -1;
    const existing = idx >= 0 ? quotas[idx]! : quotas.find((q) => q.provider === provider) ?? null;

    if (provider === "codex" && localHost && sniffed?.codex && hasQuotaWindows(sniffed.codex)) {
      const hasExistingWin = Boolean(existing?.primary || existing?.secondary);
      const sniffNewer = (sniffed.codex.sampledAt ?? 0) > (existing?.sampledAt ?? 0);
      if (!existing || !hasExistingWin || sniffNewer) {
        const nextItem = toQuotaItem(localHost, "codex", sniffed.codex, now, winUsage, "rollout-rate-limits");
        if (idx >= 0) quotas[idx] = nextItem; else quotas.push(nextItem);
      }
    }

    const meta = provider === "agy" ? sniffed?.agy : provider === "claude-code" ? sniffed?.claude : null;
    if (localHost && meta?.hasWindows && !existing) {
      quotas.push(toQuotaItem(localHost, provider, meta.snapshot, meta.sampledAt, winUsage, "local-cache"));
    }

    const activeQuota = quotas.find((q) => q.provider === provider) ?? null;
    const planType = activeQuota?.planType ?? meta?.snapshot.planType ?? null;
    const primary = activeQuota?.primary ?? (meta ? windowToView(meta.snapshot.primary) : null);
    const secondary = activeQuota?.secondary ?? (meta ? windowToView(meta.snapshot.secondary) : null);
    if (activeQuota || planType || winUsage.sessions7d > 0 || winUsage.tokens7d > 0) {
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
      });
    }
  }
  return { quotas, subscriptionWindows };
}

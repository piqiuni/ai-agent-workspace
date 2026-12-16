import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HostConfig, HostRow } from "../db/hosts.js";
import { resolveProviderBinary } from "../providerBinaries.js";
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
const AGY_CLI_TIMEOUT_MS = 8_000;
const AGY_CLI_CACHE_TTL_MS = 60_000;
const AGY_CLI_MAX_BUFFER_BYTES = 1024 * 1024;

export interface SubscriptionSniffOptions { codexHome?: string; agyHome?: string; claudeHome?: string; maxFiles?: number; maxTailBytes?: number; now?: number; }
export interface LocalQuotaMetaResult { snapshot: CodexRateLimitsSnapshot; sampledAt: number; hasWindows: boolean; }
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
  /** Test/diagnostic identity; the CLI itself always reads the current profile. */
  accountId?: string;
  /** Isolated home used to verify a saved account without switching the live one. */
  homeOverride?: string;
  runner?: (
    binary: string,
    args: string[],
    timeoutMs: number,
    env?: NodeJS.ProcessEnv,
  ) => Promise<string>;
}
interface SniffCacheEntry {
  at: number;
  codex: CodexRateLimitsSnapshot | null;
  codexSawNullLimits: boolean;
  agy: LocalQuotaMetaResult | null;
  claude: LocalQuotaMetaResult | null;
}
interface AgyCliCacheEntry { at: number; stdout: string; }

const sniffCache = new Map<string, SniffCacheEntry>();
const agyCliCache = new Map<string, AgyCliCacheEntry>();
const agyCliInFlight = new Map<string, Promise<string | null>>();

export function clearSubscriptionQuotaCache(): void {
  sniffCache.clear();
  agyCliCache.clear();
  agyCliInFlight.clear();
}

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

function linesHaveNullRateLimits(lines: readonly string[]): boolean {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim();
    if (!line || line[0] !== "{" || !line.includes("rate_limits")) continue;
    let record: Record<string, unknown> | null = null;
    try { record = recordOf(JSON.parse(line)); } catch { continue; }
    if (!record) continue;
    const payload = recordOf(record.payload);
    if (payload && Object.prototype.hasOwnProperty.call(payload, "rate_limits") && payload.rate_limits === null) {
      return true;
    }
    if (Object.prototype.hasOwnProperty.call(record, "rate_limits") && record.rate_limits === null) {
      return true;
    }
    const rawLimits = recordOf(payload?.rate_limits ?? record.rate_limits);
    if (rawLimits && rawLimits.primary === null && rawLimits.secondary === null) return true;
  }
  return false;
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

function sniffCodexRolloutDetails(
  options: { codexHome?: string; maxFiles?: number; maxTailBytes?: number; now?: number } = {},
): { snapshot: CodexRateLimitsSnapshot | null; sawNullLimits: boolean } {
  const codexHome = expandHome(options.codexHome?.trim() || process.env.CODEX_HOME?.trim() || "~/.codex");
  const files = walkCodexRollouts(path.join(codexHome, "sessions"));
  if (files.length === 0) return { snapshot: null, sawNullLimits: false };
  const limit = Math.max(1, options.maxFiles ?? DEFAULT_MAX_FILES);
  const tailBytes = Math.max(4096, options.maxTailBytes ?? DEFAULT_MAX_TAIL_BYTES);
  let fallbackMeta: CodexRateLimitsSnapshot | null = null;
  let sawNullLimits = false;
  for (const file of files.slice(0, limit)) {
    const lines = readTailLines(file.filePath, tailBytes);
    const found = extractLatestRateLimitsFromLines(lines, Math.round(file.mtimeMs));
    if (found && hasQuotaWindows(found)) return { snapshot: found, sawNullLimits: false };
    if (linesHaveNullRateLimits(lines)) sawNullLimits = true;
    if (found && !fallbackMeta) fallbackMeta = found;
  }
  return { snapshot: fallbackMeta, sawNullLimits };
}

/** Zero-token, zero-network read-only sniff of Codex `rate_limits` from local rollouts. */
export function sniffCodexRolloutRateLimits(
  options: { codexHome?: string; maxFiles?: number; maxTailBytes?: number; now?: number } = {},
): CodexRateLimitsSnapshot | null {
  return sniffCodexRolloutDetails(options).snapshot;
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
      if (err) reject(err);
      else resolve(out);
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

  if (!options.bypassCache) {
    const cached = agyCliCache.get(cacheKey);
    if (cached && now >= cached.at && now - cached.at < AGY_CLI_CACHE_TTL_MS) {
      return cached.stdout ? parseAgyCliUsageJson(cached.stdout, now) : [];
    }
  }

  let pending = !options.bypassCache ? agyCliInFlight.get(cacheKey) : undefined;
  if (!pending) {
    const cliEnv = options.homeOverride
      ? { ...process.env, HOME: options.homeOverride, USERPROFILE: options.homeOverride }
      : process.env;
    const runner = options.runner ?? defaultAgyCliRunner;
    pending = runner(binary, ["usage", "--json"], AGY_CLI_TIMEOUT_MS, cliEnv)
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
        agyCliCache.set(cacheKey, { at: penaltyAt, stdout: "" });
        return null;
      })
      .finally(() => {
        if (agyCliInFlight.get(cacheKey) === pending) agyCliInFlight.delete(cacheKey);
      });
    if (!options.bypassCache) agyCliInFlight.set(cacheKey, pending);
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
  const codexDetails = sniffCodexRolloutDetails({ codexHome: options.codexHome ?? host.config.codexHome, maxFiles: options.maxFiles, maxTailBytes: options.maxTailBytes, now });
  const entry: SniffCacheEntry = {
    at: now,
    codex: codexDetails.snapshot,
    codexSawNullLimits: codexDetails.sawNullLimits,
    agy: sniffAgyLocalQuotaMeta({ agyHome: options.agyHome, now }),
    claude: sniffClaudeLocalQuotaMeta({ claudeHome: options.claudeHome, now }),
  };
  sniffCache.set(key, entry);
  return entry;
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

export function enrichQuotasWithLocalSubscriptions(params: {
  localHost: HostRow | null;
  existingQuotas: UsageQuotaItem[];
  ledgerRows: readonly UsageLedgerRecord[];
  providerFilter?: UsageProviderId | null;
  now: number;
  options?: SubscriptionSniffOptions;
  bypassCache?: boolean;
  agyCliGroups?: readonly AgyCliQuotaGroup[];
}): { quotas: UsageQuotaItem[]; subscriptionWindows: UsageSubscriptionWindowSummary[] } {
  const { localHost, existingQuotas, ledgerRows, providerFilter, now, options, bypassCache, agyCliGroups } = params;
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

  const sniffed = localHost ? readCachedSniff(localHost, now, options, bypassCache) : null;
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

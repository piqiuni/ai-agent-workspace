import fs from "node:fs";
import path from "node:path";
import { parseJsonStripBom } from "../jsonBom.js";
import { env } from "../env.js";
import {
  atomicWritePrivateFile,
  listAgyAccounts,
  refreshAgyAccountQuotas,
  switchAgyAccount,
  type AgyAccountsOptions,
} from "./agyAccounts.js";
import type {
  AgyAccountSummary,
  AgyQuotaGroupId,
  AutoSwitchConfigDto,
  AutoSwitchLogEntry,
  AutoSwitchStatus,
  AutoSwitchView,
} from "./types.js";

export interface StoredAutoSwitchConfig {
  enabled: boolean;
  thresholdPercent: number;
  watchGroups: AgyQuotaGroupId[];
  normalIntervalSec: number;
  lowIntervalSec: number;
  criticalIntervalSec: number;
  restartOnlyRunning: boolean;
  webhookUrl: string | null;
  updatedAt: number;
}

export interface AutoSwitchOptions extends AgyAccountsOptions {
  dataDir?: string;
  configPath?: string;
  refreshBeforeCheck?: boolean;
  sendWebhook?: (url: string, payload: Record<string, unknown>) => Promise<void>;
}

const DEFAULT_CONFIG: StoredAutoSwitchConfig = {
  enabled: false,
  thresholdPercent: 20,
  watchGroups: ["gemini", "claude-gpt"],
  normalIntervalSec: 300,
  lowIntervalSec: 120,
  criticalIntervalSec: 60,
  restartOnlyRunning: true,
  webhookUrl: null,
  updatedAt: 0,
};

const MAX_LOGS = 50;
const state = {
  running: false,
  timer: null as NodeJS.Timeout | null,
  lastCheckAt: null as number | null,
  lastSwitchAt: null as number | null,
  lastError: null as string | null,
  currentTier: "stopped" as AutoSwitchStatus["currentTier"],
  nextIntervalSec: DEFAULT_CONFIG.normalIntervalSec,
  logs: [] as AutoSwitchLogEntry[],
};

function resolveConfigPath(opts: AutoSwitchOptions = {}): string {
  if (opts.configPath) return opts.configPath;
  return path.join(opts.dataDir ?? env.dataDir, "provider-accounts", "autoswitch.json");
}

function clampNumber(raw: unknown, fallback: number, min: number, max: number): number {
  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function normalizeWatchGroups(raw: unknown): AgyQuotaGroupId[] {
  if (!Array.isArray(raw)) return ["gemini", "claude-gpt"];
  const valid = raw.filter(
    (item): item is AgyQuotaGroupId => item === "gemini" || item === "claude-gpt",
  );
  return valid.length > 0 ? Array.from(new Set(valid)) : ["gemini", "claude-gpt"];
}

function isSafeWebhookUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:") return true;
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function loadStoredAutoSwitchConfig(opts: AutoSwitchOptions = {}): StoredAutoSwitchConfig {
  const filePath = resolveConfigPath(opts);
  if (!fs.existsSync(filePath)) return { ...DEFAULT_CONFIG };
  try {
    const raw = parseJsonStripBom<Record<string, unknown>>(fs.readFileSync(filePath, "utf8"));
    const webhookUrl =
      typeof raw.webhookUrl === "string" && isSafeWebhookUrl(raw.webhookUrl.trim())
        ? raw.webhookUrl.trim()
        : null;
    return {
      enabled: Boolean(raw.enabled),
      thresholdPercent: clampNumber(raw.thresholdPercent, DEFAULT_CONFIG.thresholdPercent, 1, 90),
      watchGroups: normalizeWatchGroups(raw.watchGroups),
      normalIntervalSec: clampNumber(raw.normalIntervalSec, DEFAULT_CONFIG.normalIntervalSec, 30, 3600),
      lowIntervalSec: clampNumber(raw.lowIntervalSec, DEFAULT_CONFIG.lowIntervalSec, 30, 1800),
      criticalIntervalSec: clampNumber(raw.criticalIntervalSec, DEFAULT_CONFIG.criticalIntervalSec, 15, 600),
      restartOnlyRunning: raw.restartOnlyRunning !== false,
      webhookUrl,
      updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function sanitizeAutoSwitchConfig(stored: StoredAutoSwitchConfig): AutoSwitchConfigDto {
  return {
    enabled: stored.enabled,
    thresholdPercent: stored.thresholdPercent,
    watchGroups: [...stored.watchGroups],
    normalIntervalSec: stored.normalIntervalSec,
    lowIntervalSec: stored.lowIntervalSec,
    criticalIntervalSec: stored.criticalIntervalSec,
    restartOnlyRunning: stored.restartOnlyRunning,
    webhookConfigured: Boolean(stored.webhookUrl && stored.webhookUrl.trim()),
    updatedAt: stored.updatedAt,
  };
}

export function updateAutoSwitchConfig(
  patch: Partial<{
    enabled: boolean;
    thresholdPercent: number;
    watchGroups: AgyQuotaGroupId[];
    normalIntervalSec: number;
    lowIntervalSec: number;
    criticalIntervalSec: number;
    restartOnlyRunning: boolean;
    webhookUrl: string | null;
    clearWebhook: boolean;
  }>,
  opts: AutoSwitchOptions = {},
): AutoSwitchConfigDto {
  const current = loadStoredAutoSwitchConfig(opts);
  const now = opts.now ?? Date.now();
  let nextWebhook = current.webhookUrl;
  if (patch.clearWebhook) {
    nextWebhook = null;
  } else if (patch.webhookUrl !== undefined) {
    const trimmed = typeof patch.webhookUrl === "string" ? patch.webhookUrl.trim() : "";
    nextWebhook = trimmed && isSafeWebhookUrl(trimmed) ? trimmed : null;
  }
  const next: StoredAutoSwitchConfig = {
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled,
    thresholdPercent: clampNumber(
      patch.thresholdPercent ?? current.thresholdPercent,
      current.thresholdPercent,
      1,
      90,
    ),
    watchGroups:
      patch.watchGroups !== undefined
        ? normalizeWatchGroups(patch.watchGroups)
        : current.watchGroups,
    normalIntervalSec: clampNumber(
      patch.normalIntervalSec ?? current.normalIntervalSec,
      current.normalIntervalSec,
      30,
      3600,
    ),
    lowIntervalSec: clampNumber(
      patch.lowIntervalSec ?? current.lowIntervalSec,
      current.lowIntervalSec,
      30,
      1800,
    ),
    criticalIntervalSec: clampNumber(
      patch.criticalIntervalSec ?? current.criticalIntervalSec,
      current.criticalIntervalSec,
      15,
      600,
    ),
    restartOnlyRunning:
      patch.restartOnlyRunning !== undefined
        ? Boolean(patch.restartOnlyRunning)
        : current.restartOnlyRunning,
    webhookUrl: nextWebhook,
    updatedAt: now,
  };
  atomicWritePrivateFile(resolveConfigPath(opts), JSON.stringify(next, null, 2), 0o600);
  if (state.running) rescheduleDaemon(opts);
  return sanitizeAutoSwitchConfig(next);
}

function minWatchedRemaining(
  account: AgyAccountSummary,
  watchGroups: readonly AgyQuotaGroupId[],
): number | null {
  const values = account.quotaGroups
    .filter((group) => watchGroups.includes(group.groupKey))
    .map((group) => group.minRemainingPercent)
    .filter((val): val is number => val !== null);
  return values.length > 0 ? Math.min(...values) : account.minRemainingPercent;
}

export function resolveAutoSwitchTier(
  active: AgyAccountSummary | null,
  config: StoredAutoSwitchConfig,
): { tier: "normal" | "low" | "critical"; intervalSec: number } {
  if (!active) return { tier: "normal", intervalSec: config.normalIntervalSec };
  const minPct = minWatchedRemaining(active, config.watchGroups);
  if (active.isForbidden || (minPct !== null && minPct <= Math.min(10, config.thresholdPercent))) {
    return { tier: "critical", intervalSec: config.criticalIntervalSec };
  }
  if (minPct !== null && minPct <= config.thresholdPercent + 15) {
    return { tier: "low", intervalSec: config.lowIntervalSec };
  }
  return { tier: "normal", intervalSec: config.normalIntervalSec };
}

function appendLog(entry: AutoSwitchLogEntry): void {
  state.logs = [entry, ...state.logs].slice(0, MAX_LOGS);
}

export function getAutoSwitchView(opts: AutoSwitchOptions = {}): AutoSwitchView {
  const stored = loadStoredAutoSwitchConfig(opts);
  const overview = listAgyAccounts(opts);
  const active = overview.accounts.find((a) => a.isActive) ?? null;
  const resolved = resolveAutoSwitchTier(active, stored);
  return {
    config: sanitizeAutoSwitchConfig(stored),
    status: {
      running: state.running && stored.enabled,
      currentTier: state.running && stored.enabled ? resolved.tier : "stopped",
      nextIntervalSec: state.running && stored.enabled ? resolved.intervalSec : stored.normalIntervalSec,
      lastCheckAt: state.lastCheckAt,
      lastSwitchAt: state.lastSwitchAt,
      lastError: state.lastError,
      logs: [...state.logs],
    },
  };
}

export function resetAutoSwitchRuntimeStateForTest(): void {
  stopAutoSwitchDaemon();
  state.lastCheckAt = null;
  state.lastSwitchAt = null;
  state.lastError = null;
  state.currentTier = "stopped";
  state.nextIntervalSec = DEFAULT_CONFIG.normalIntervalSec;
  state.logs = [];
}

export async function evaluateAutoSwitchOnce(opts: AutoSwitchOptions = {}): Promise<{
  switched: boolean;
  reason: string;
  switchedToEmail: string | null;
  view: AutoSwitchView;
}> {
  const now = opts.now ?? Date.now();
  const stored = loadStoredAutoSwitchConfig(opts);
  state.lastCheckAt = now;
  state.lastError = null;

  try {
    const overview = opts.refreshBeforeCheck
      ? await refreshAgyAccountQuotas(opts)
      : listAgyAccounts(opts);
    const active = overview.accounts.find((a) => a.isActive) ?? null;
    const resolved = resolveAutoSwitchTier(active, stored);
    state.currentTier = stored.enabled ? resolved.tier : "stopped";
    state.nextIntervalSec = resolved.intervalSec;

    if (!overview.available || !active) {
      return {
        switched: false,
        reason: "no_active_account",
        switchedToEmail: null,
        view: getAutoSwitchView(opts),
      };
    }

    const activeMin = minWatchedRemaining(active, stored.watchGroups);
    const belowThreshold =
      activeMin !== null && activeMin <= stored.thresholdPercent;
    if (!active.isForbidden && !belowThreshold) {
      appendLog({
        timestamp: now,
        action: "checked",
        fromEmail: active.email,
        toEmail: null,
        reason: "quota_healthy",
        remainingPercent: activeMin,
      });
      return {
        switched: false,
        reason: "quota_healthy",
        switchedToEmail: null,
        view: getAutoSwitchView(opts),
      };
    }

    // Rank non-forbidden, non-disabled candidate accounts by highest min watched remaining
    const candidates = overview.accounts
      .filter((acc) => acc.id !== active.id && !acc.disabled && !acc.isForbidden)
      .map((acc) => ({
        account: acc,
        score: minWatchedRemaining(acc, stored.watchGroups) ?? 100,
      }))
      .filter((item) => item.score > stored.thresholdPercent)
      .sort((a, b) => b.score - a.score);

    const best = candidates[0]?.account;
    if (!best) {
      appendLog({
        timestamp: now,
        action: "skipped",
        fromEmail: active.email,
        toEmail: null,
        reason: "no_eligible_candidate",
        remainingPercent: activeMin,
      });
      return {
        switched: false,
        reason: "no_eligible_candidate",
        switchedToEmail: null,
        view: getAutoSwitchView(opts),
      };
    }

    const result = await switchAgyAccount(best.id, {
      ...opts,
      restartRunning: stored.restartOnlyRunning,
    });
    const switchReason = active.isForbidden ? "account_forbidden" : "below_threshold";
    state.lastSwitchAt = now;
    appendLog({
      timestamp: now,
      action: "switched",
      fromEmail: active.email,
      toEmail: result.switchedTo.email,
      reason: switchReason,
      remainingPercent: activeMin,
    });

    if (stored.webhookUrl) {
      const sender =
        opts.sendWebhook ??
        (async (url: string, body: Record<string, unknown>) => {
          await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          });
        });
      await sender(stored.webhookUrl, {
        msgtype: "text",
        event: "agy_auto_switch",
        from: active.email,
        to: result.switchedTo.email,
        reason: switchReason,
        remainingPercent: activeMin,
      }).catch(() => undefined);
    }

    return {
      switched: true,
      reason: switchReason,
      switchedToEmail: result.switchedTo.email,
      view: getAutoSwitchView(opts),
    };
  } catch (error) {
    const msg = (error as Error).message || "auto_switch_failed";
    state.lastError = msg;
    appendLog({
      timestamp: now,
      action: "error",
      fromEmail: null,
      toEmail: null,
      reason: msg,
      remainingPercent: null,
    });
    return {
      switched: false,
      reason: "error",
      switchedToEmail: null,
      view: getAutoSwitchView(opts),
    };
  }
}

function scheduleNextTick(opts: AutoSwitchOptions = {}): void {
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  if (!state.running) return;
  const stored = loadStoredAutoSwitchConfig(opts);
  if (!stored.enabled) {
    state.currentTier = "stopped";
    return;
  }
  const overview = listAgyAccounts(opts);
  const active = overview.accounts.find((a) => a.isActive) ?? null;
  const resolved = resolveAutoSwitchTier(active, stored);
  state.currentTier = resolved.tier;
  state.nextIntervalSec = resolved.intervalSec;

  state.timer = setTimeout(() => {
    void evaluateAutoSwitchOnce({ ...opts, refreshBeforeCheck: true }).finally(() => {
      scheduleNextTick(opts);
    });
  }, resolved.intervalSec * 1_000);
  state.timer.unref?.();
}

function rescheduleDaemon(opts: AutoSwitchOptions = {}): void {
  scheduleNextTick(opts);
}

export function startAutoSwitchDaemon(opts: AutoSwitchOptions = {}): void {
  if (state.running) return;
  state.running = true;
  scheduleNextTick(opts);
}

export function stopAutoSwitchDaemon(): void {
  state.running = false;
  state.currentTier = "stopped";
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
}

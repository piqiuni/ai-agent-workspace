import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseJsonStripBom } from "../jsonBom.js";
import { probeAgyCliSubscriptionQuota, type AgyCliQuotaGroup } from "../usage/subscriptionQuota.js";
import {
  ProviderAccountError,
  type AgyAccountQuotaBucket,
  type AgyAccountSummary,
  type AgyAccountsOverview,
  type AgyQuotaGroupId,
  type AgyQuotaGroupSummary,
} from "./types.js";

export interface AgyAccountsOptions {
  toolsDir?: string;
  authDir?: string;
  googleAccountsPath?: string;
  homeDir?: string;
  agyBin?: string;
  now?: number;
  signal?: AbortSignal;
  probeQuota?: typeof probeAgyCliSubscriptionQuota;
  restartRunningClient?: (
    signal?: AbortSignal,
  ) => Promise<{ restarted: boolean; resumedCount: number }>;
}

interface RawAgyIndexEntry {
  id?: unknown;
  email?: unknown;
  name?: unknown;
  disabled?: unknown;
  proxy_disabled?: unknown;
  created_at?: unknown;
  last_used?: unknown;
}

interface RawAgyAccountsIndex {
  version?: unknown;
  accounts?: unknown;
  current_account_id?: unknown;
  current_target_ide?: unknown;
  current_classic_account_id?: unknown;
}

interface RawAgyAccountRecord {
  id?: unknown;
  email?: unknown;
  name?: unknown;
  token?: unknown;
  quota?: unknown;
  disabled?: unknown;
  proxy_disabled?: unknown;
  created_at?: unknown;
  last_used?: unknown;
  [key: string]: unknown;
}

const VALID_ID_RE = /^[A-Za-z0-9._-]+$/;

function resolvePaths(opts: AgyAccountsOptions = {}) {
  const home = opts.homeDir ?? os.homedir();
  const toolsDir = opts.toolsDir ?? path.join(home, ".antigravity_tools");
  const authDir = opts.authDir ?? path.join(home, ".gemini", "antigravity-cli");
  const legacyAuthDir = path.join(authDir, "auth");
  const googleAccountsPath =
    opts.googleAccountsPath ?? path.join(home, ".gemini", "google_accounts.json");
  return {
    toolsDir,
    accountsDir: path.join(toolsDir, "accounts"),
    indexPath: path.join(toolsDir, "accounts.json"),
    authDir,
    legacyAuthDir,
    antigravityTokenPath: path.join(authDir, "antigravity-oauth-token"),
    jetskiTokenPath: path.join(authDir, "jetski-standalone-oauth-token"),
    legacyAntigravityTokenPath: path.join(legacyAuthDir, "antigravity-oauth-token"),
    legacyJetskiTokenPath: path.join(legacyAuthDir, "jetski-standalone-oauth-token"),
    googleAccountsPath,
  };
}

function assertValidAccountId(accountId: string): string {
  const clean = String(accountId ?? "").trim();
  if (!clean || !VALID_ID_RE.test(clean) || clean.includes("..")) {
    throw new ProviderAccountError(400, "invalid_account_id", "Invalid Antigravity account ID");
  }
  return clean;
}

function cliOAuthPayload(token: unknown, email: string): Record<string, unknown> {
  const record =
    token && typeof token === "object" && !Array.isArray(token)
      ? (token as Record<string, unknown>)
      : {};
  const nested = record.token;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    return {
      ...record,
      auth_method:
        typeof record.auth_method === "string" && record.auth_method.trim()
          ? record.auth_method
          : "consumer",
      id_token_email:
        typeof record.id_token_email === "string" && record.id_token_email.trim()
          ? record.id_token_email
          : email,
    };
  }
  return {
    token: record,
    auth_method:
      typeof record.auth_method === "string" && record.auth_method.trim()
        ? record.auth_method
        : "consumer",
    id_token_email: email,
  };
}

function legacyOAuthPayload(token: unknown, email: string): Record<string, unknown> {
  const record =
    token && typeof token === "object" && !Array.isArray(token)
      ? (token as Record<string, unknown>)
      : {};
  const nested =
    record.token && typeof record.token === "object" && !Array.isArray(record.token)
      ? (record.token as Record<string, unknown>)
      : record;
  return { ...nested, id_token_email: email };
}

function readJsonSafe(filePath: string): unknown {
  if (!fs.existsSync(filePath)) return null;
  try {
    return parseJsonStripBom(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function atomicWritePrivateFile(filePath: string, content: string, mode = 0o600): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomUUID()}`,
  );
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode });
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(tmpPath, mode);
      } catch {
        /* ignore chmod failures on filesystems without POSIX perms */
      }
    }
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      /* ignore cleanup errors */
    }
    throw error;
  }
}

function toMsTimestamp(raw: unknown): number | null {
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

function parseQuotaGroups(rawQuota: unknown): AgyQuotaGroupSummary[] {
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
        resetsAt: typeof b.reset_time === "string" && b.reset_time.trim() ? b.reset_time.trim() : null,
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

function readAuthTokenEmail(filePath: string): string | null {
  const parsed = readJsonSafe(filePath);
  if (!parsed || typeof parsed !== "object") return null;
  const rec = parsed as Record<string, unknown>;
  const direct =
    typeof rec.id_token_email === "string" && rec.id_token_email.trim()
      ? rec.id_token_email.trim()
      : typeof rec.email === "string" && rec.email.trim()
        ? rec.email.trim()
        : null;
  if (direct) return direct;
  const nested =
    rec.token && typeof rec.token === "object" && !Array.isArray(rec.token)
      ? (rec.token as Record<string, unknown>)
      : null;
  const nestedEmail =
    nested && typeof nested.id_token_email === "string" && nested.id_token_email.trim()
      ? nested.id_token_email.trim()
      : nested && typeof nested.email === "string" && nested.email.trim()
        ? nested.email.trim()
        : null;
  if (nestedEmail) return nestedEmail;
  if (typeof rec.id_token === "string") {
    return extractEmailFromJwt(rec.id_token);
  }
  if (nested && typeof nested.id_token === "string") {
    return extractEmailFromJwt(nested.id_token);
  }
  return null;
}

function extractEmailFromJwt(token: string): string | null {
  try {
    const parts = token.split(".");
    if (parts.length < 2) return null;
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    return typeof payload.email === "string" && payload.email.trim() ? payload.email.trim() : null;
  } catch {
    return null;
  }
}

export function listAgyAccounts(opts: AgyAccountsOptions = {}): AgyAccountsOverview {
  const paths = resolvePaths(opts);
  const rawIndex = readJsonSafe(paths.indexPath) as RawAgyAccountsIndex | null;
  const authEmailMain =
    readAuthTokenEmail(paths.antigravityTokenPath) ??
    readAuthTokenEmail(paths.legacyAntigravityTokenPath);
  const authEmailJetski =
    readAuthTokenEmail(paths.jetskiTokenPath) ??
    readAuthTokenEmail(paths.legacyJetskiTokenPath);
  const authEmail = authEmailMain ?? authEmailJetski;

  if (!rawIndex || typeof rawIndex !== "object" || !Array.isArray(rawIndex.accounts)) {
    return {
      available: false,
      currentAccountId: null,
      activeDrift: false,
      authEmail,
      accounts: [],
    };
  }

  const currentId =
    typeof rawIndex.current_account_id === "string" && rawIndex.current_account_id.trim()
      ? rawIndex.current_account_id.trim()
      : null;

  const accounts: AgyAccountSummary[] = [];
  for (const entry of rawIndex.accounts as RawAgyIndexEntry[]) {
    if (!entry || typeof entry !== "object") continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!id || !VALID_ID_RE.test(id)) continue;

    const record = readJsonSafe(path.join(paths.accountsDir, `${id}.json`)) as RawAgyAccountRecord | null;
    const email =
      (record && typeof record.email === "string" && record.email.trim()) ||
      (typeof entry.email === "string" ? entry.email.trim() : "") ||
      id;
    const name =
      (record && typeof record.name === "string" && record.name.trim()) ||
      (typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : null);

    const quotaObj =
      record?.quota && typeof record.quota === "object"
        ? (record.quota as Record<string, unknown>)
        : null;
    const tokenObj =
      record?.token && typeof record.token === "object"
        ? (record.token as Record<string, unknown>)
        : null;

    const quotaGroups = parseQuotaGroups(quotaObj);
    const groupMins = quotaGroups
      .map((g) => g.minRemainingPercent)
      .filter((v): v is number => v !== null);
    const minRemainingPercent = groupMins.length > 0 ? Math.min(...groupMins) : null;
    const isActive = currentId === id;
    const expectedEmailLower = email.toLowerCase();
    const tokenMainMatches = authEmailMain ? authEmailMain.toLowerCase() === expectedEmailLower : false;
    const tokenJetskiMatches = authEmailJetski
      ? authEmailJetski.toLowerCase() === expectedEmailLower
      : false;
    const driftDetected =
      isActive &&
      ((authEmailMain !== null && !tokenMainMatches) ||
        (authEmailJetski !== null && !tokenJetskiMatches));

    accounts.push({
      id,
      email,
      name,
      isActive,
      activeDrift: driftDetected,
      tokenSynced: isActive && !driftDetected && (tokenMainMatches || tokenJetskiMatches),
      subscriptionTier:
        quotaObj && typeof quotaObj.subscription_tier === "string"
          ? quotaObj.subscription_tier
          : null,
      isForbidden: Boolean(quotaObj?.is_forbidden),
      forbiddenReason:
        quotaObj && typeof quotaObj.forbidden_reason === "string" && quotaObj.forbidden_reason.trim()
          ? quotaObj.forbidden_reason.trim()
          : null,
      disabled: Boolean(record?.disabled ?? entry.disabled),
      lastUsedAt: toMsTimestamp(record?.last_used ?? entry.last_used),
      quotaUpdatedAt: toMsTimestamp(quotaObj?.last_updated),
      expiryTimestamp: toMsTimestamp(tokenObj?.expiry_timestamp),
      quotaGroups,
      minRemainingPercent,
    });
  }

  return {
    available: true,
    currentAccountId: currentId,
    activeDrift: accounts.some((a) => a.activeDrift),
    authEmail,
    accounts,
  };
}

export interface SwitchAgyAccountResult {
  overview: AgyAccountsOverview;
  switchedTo: AgyAccountSummary;
  restarted: boolean;
  resumedCount: number;
}

export async function switchAgyAccount(
  accountId: string,
  opts: AgyAccountsOptions & { restartRunning?: boolean } = {},
): Promise<SwitchAgyAccountResult> {
  const safeId = assertValidAccountId(accountId);
  const paths = resolvePaths(opts);
  const nowMs = opts.now ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);

  const accountPath = path.join(paths.accountsDir, `${safeId}.json`);
  const record = readJsonSafe(accountPath) as RawAgyAccountRecord | null;
  if (!record || typeof record !== "object") {
    throw new ProviderAccountError(404, "account_not_found", `Antigravity account "${safeId}" not found`);
  }
  const token = record.token;
  if (!token || typeof token !== "object" || Array.isArray(token)) {
    throw new ProviderAccountError(400, "missing_token", `Antigravity account "${safeId}" has no OAuth token`);
  }

  const email =
    typeof record.email === "string" && record.email.trim()
      ? record.email.trim()
      : typeof (token as Record<string, unknown>).email === "string"
        ? String((token as Record<string, unknown>).email).trim()
        : "";
  if (!email) {
    throw new ProviderAccountError(400, "missing_email", `Antigravity account "${safeId}" has no email`);
  }

  // New AGY builds wrap the OAuth token; legacy builds read the flattened token.
  const sessionTokenPayload = cliOAuthPayload(token, email);
  const serializedToken = JSON.stringify(sessionTokenPayload, null, 2);
  const legacySerializedToken = JSON.stringify(legacyOAuthPayload(token, email), null, 2);
  atomicWritePrivateFile(paths.antigravityTokenPath, serializedToken, 0o600);
  atomicWritePrivateFile(paths.jetskiTokenPath, serializedToken, 0o600);
  atomicWritePrivateFile(paths.legacyAntigravityTokenPath, legacySerializedToken, 0o600);
  atomicWritePrivateFile(paths.legacyJetskiTokenPath, legacySerializedToken, 0o600);

  // Update accounts/<id>.json last_used
  const nextRecord: RawAgyAccountRecord = {
    ...record,
    last_used: nowSec,
  };
  atomicWritePrivateFile(accountPath, JSON.stringify(nextRecord, null, 2), 0o600);

  // Update accounts.json current_account_id & last_used
  const rawIndex = (readJsonSafe(paths.indexPath) as RawAgyAccountsIndex | null) ?? {
    version: "2.0",
    accounts: [],
  };
  const rawEntries = Array.isArray(rawIndex.accounts) ? (rawIndex.accounts as RawAgyIndexEntry[]) : [];
  let updatedEntry = false;
  const nextEntries = rawEntries.map((entry) => {
    if (entry && typeof entry === "object" && entry.id === safeId) {
      updatedEntry = true;
      return { ...entry, last_used: nowSec };
    }
    return entry;
  });
  if (!updatedEntry) {
    nextEntries.push({
      id: safeId,
      email,
      name: typeof record.name === "string" ? record.name : null,
      disabled: Boolean(record.disabled),
      proxy_disabled: Boolean(record.proxy_disabled),
      created_at: record.created_at ?? nowSec,
      last_used: nowSec,
    });
  }
  const nextIndex = {
    ...rawIndex,
    current_account_id: safeId,
    accounts: nextEntries,
  };
  atomicWritePrivateFile(paths.indexPath, JSON.stringify(nextIndex, null, 2), 0o600);

  // Also sync ~/.gemini/google_accounts.json active email if file exists
  const googleAccounts = readJsonSafe(paths.googleAccountsPath);
  if (googleAccounts && typeof googleAccounts === "object" && !Array.isArray(googleAccounts)) {
    const nextGoogleAccounts = {
      ...(googleAccounts as Record<string, unknown>),
      active: email,
    };
    atomicWritePrivateFile(
      paths.googleAccountsPath,
      JSON.stringify(nextGoogleAccounts, null, 2),
      0o600,
    );
  }

  let restarted = false;
  let resumedCount = 0;
  if (opts.restartRunning && opts.restartRunningClient) {
    if (opts.signal?.aborted) {
      const error = new Error("AGY account switch cancelled");
      error.name = "AbortError";
      throw error;
    }
    const hookResult = await opts.restartRunningClient(opts.signal).catch((error) => {
      if (opts.signal?.aborted) throw error;
      return { restarted: false, resumedCount: 0 };
    });
    restarted = Boolean(hookResult.restarted);
    resumedCount = hookResult.resumedCount ?? 0;
  }

  const overview = listAgyAccounts(opts);
  const switchedTo = overview.accounts.find((a) => a.id === safeId);
  if (!switchedTo) {
    throw new ProviderAccountError(500, "switch_verify_failed", "Switched account disappeared from index");
  }
  return { overview, switchedTo, restarted, resumedCount };
}

function mergeCliGroupsIntoRawQuota(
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

function isolatedAgyHome(token: unknown, email: string): string | null {
  if (!token || typeof token !== "object" || Array.isArray(token)) return null;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-agy-quota-"));
  const cliHome = path.join(root, ".gemini", "antigravity-cli");
  const authDir = path.join(cliHome, "auth");
  fs.mkdirSync(authDir, { recursive: true });
  const encoded = JSON.stringify(cliOAuthPayload(token, email), null, 2);
  const legacyEncoded = JSON.stringify(legacyOAuthPayload(token, email), null, 2);
  atomicWritePrivateFile(path.join(cliHome, "antigravity-oauth-token"), encoded, 0o600);
  atomicWritePrivateFile(path.join(authDir, "antigravity-oauth-token"), legacyEncoded, 0o600);
  atomicWritePrivateFile(
    path.join(authDir, "jetski-standalone-oauth-token"),
    legacyEncoded,
    0o600,
  );
  return root;
}

function removeIsolatedAgyHome(root: string): void {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup; the directory contains a short-lived token copy */
  }
}

export async function refreshAgyAccountQuotas(
  opts: AgyAccountsOptions = {},
): Promise<AgyAccountsOverview & { refreshed: boolean; warning?: string }> {
  const paths = resolvePaths(opts);
  const overview = listAgyAccounts(opts);
  if (!overview.currentAccountId) {
    return { ...overview, refreshed: false, warning: "no_active_account" };
  }
  const probe = opts.probeQuota ?? probeAgyCliSubscriptionQuota;
  const nowMs = opts.now ?? Date.now();
  const liveEmail = overview.authEmail?.trim().toLowerCase() ?? "";
  const liveAccount =
    liveEmail
      ? overview.accounts.find((account) => account.email.trim().toLowerCase() === liveEmail)
      : null;
  let refreshedCount = 0;
  const warnings: string[] = [];

  for (const account of overview.accounts) {
    if (opts.signal?.aborted) {
      const error = new Error("AGY quota refresh cancelled");
      error.name = "AbortError";
      throw error;
    }
    const accountPath = path.join(paths.accountsDir, `${account.id}.json`);
    const record = readJsonSafe(accountPath) as RawAgyAccountRecord | null;
    if (!record || typeof record !== "object") continue;
    const usesLiveCli = liveAccount?.id === account.id;
    let isolatedHome: string | null = null;
    if (!usesLiveCli) {
      try {
        isolatedHome = isolatedAgyHome(record.token, account.email);
      } catch (error) {
        warnings.push(
          `${account.email}: ${(error as Error).message || "isolated_auth_failed"}`,
        );
        continue;
      }
    }
    if (!usesLiveCli && !isolatedHome) {
      warnings.push(`${account.email}: account token unavailable`);
      continue;
    }
    try {
      const groups = await probe({
        binaryOverride: opts.agyBin,
        now: nowMs,
        bypassCache: true,
        accountId: account.id,
        homeOverride: isolatedHome ?? undefined,
        signal: opts.signal,
      });
      if (opts.signal?.aborted) {
        const error = new Error("AGY quota refresh cancelled");
        error.name = "AbortError";
        throw error;
      }
      if (!groups || groups.length === 0) {
        warnings.push(`${account.email}: agy_usage_unavailable`);
        continue;
      }
      const nextRecord = {
        ...record,
        quota: mergeCliGroupsIntoRawQuota(record.quota, groups, nowMs),
      };
      atomicWritePrivateFile(accountPath, JSON.stringify(nextRecord, null, 2), 0o600);
      refreshedCount += 1;
    } catch (error) {
      if (opts.signal?.aborted) throw error;
      warnings.push(`${account.email}: ${(error as Error).message || "quota_probe_failed"}`);
    } finally {
      if (isolatedHome) removeIsolatedAgyHome(isolatedHome);
    }
  }

  return {
    ...listAgyAccounts(opts),
    refreshed: refreshedCount > 0,
    warning: warnings.length > 0 ? warnings.join("; ") : undefined,
  };
}

export function snapshotCurrentAgyAccount(
  label?: string,
  opts: AgyAccountsOptions = {},
): AgyAccountsOverview {
  const paths = resolvePaths(opts);
  const nowSec = Math.floor((opts.now ?? Date.now()) / 1000);
  const tokenRaw =
    (readJsonSafe(paths.antigravityTokenPath) as Record<string, unknown> | null) ??
    (readJsonSafe(paths.jetskiTokenPath) as Record<string, unknown> | null) ??
    (readJsonSafe(paths.legacyAntigravityTokenPath) as Record<string, unknown> | null) ??
    (readJsonSafe(paths.legacyJetskiTokenPath) as Record<string, unknown> | null);
  if (!tokenRaw || typeof tokenRaw !== "object" || Array.isArray(tokenRaw)) {
    throw new ProviderAccountError(
      404,
      "no_current_auth",
      "No current Antigravity session token found to snapshot",
    );
  }

  const email =
    (typeof tokenRaw.id_token_email === "string" && tokenRaw.id_token_email.trim()) ||
    (typeof tokenRaw.email === "string" && tokenRaw.email.trim()) ||
    (typeof tokenRaw.id_token === "string" ? extractEmailFromJwt(tokenRaw.id_token) : null) ||
    "";
  if (!email) {
    throw new ProviderAccountError(
      400,
      "missing_email",
      "Current Antigravity token does not contain an account email",
    );
  }

  const rawIndex = (readJsonSafe(paths.indexPath) as RawAgyAccountsIndex | null) ?? {
    version: "2.0",
    accounts: [],
  };
  const existingEntries = Array.isArray(rawIndex.accounts)
    ? ([...rawIndex.accounts] as RawAgyIndexEntry[])
    : [];
  const existing = existingEntries.find(
    (entry) =>
      entry &&
      typeof entry.email === "string" &&
      entry.email.toLowerCase() === email.toLowerCase(),
  );
  const rawExistingId =
    existing && typeof existing.id === "string" && existing.id.trim()
      ? existing.id.trim()
      : null;
  const id = rawExistingId ? assertValidAccountId(rawExistingId) : crypto.randomUUID();
  const displayName = label?.trim() || (existing && typeof existing.name === "string" ? existing.name : null);

  const accountPath = path.join(paths.accountsDir, `${id}.json`);
  const existingRec = (readJsonSafe(accountPath) as RawAgyAccountRecord | null) ?? {};
  const nextRecord: RawAgyAccountRecord = {
    ...existingRec,
    id,
    email,
    name: displayName,
    token: { ...tokenRaw, email },
    disabled: Boolean(existingRec.disabled),
    proxy_disabled: Boolean(existingRec.proxy_disabled),
    created_at: existingRec.created_at ?? nowSec,
    last_used: nowSec,
  };
  atomicWritePrivateFile(accountPath, JSON.stringify(nextRecord, null, 2), 0o600);

  const filtered = existingEntries.filter((entry) => entry?.id !== id);
  filtered.push({
    id,
    email,
    name: displayName,
    disabled: Boolean(nextRecord.disabled),
    proxy_disabled: Boolean(nextRecord.proxy_disabled),
    created_at: nextRecord.created_at ?? nowSec,
    last_used: nowSec,
  });

  atomicWritePrivateFile(
    paths.indexPath,
    JSON.stringify(
      {
        ...rawIndex,
        version: rawIndex.version ?? "2.0",
        current_account_id: id,
        accounts: filtered,
      },
      null,
      2,
    ),
    0o600,
  );
  return listAgyAccounts(opts);
}

export function deleteAgyAccount(
  accountId: string,
  opts: AgyAccountsOptions & { force?: boolean } = {},
): AgyAccountsOverview {
  const safeId = assertValidAccountId(accountId);
  const paths = resolvePaths(opts);
  const rawIndex = readJsonSafe(paths.indexPath) as RawAgyAccountsIndex | null;
  if (!rawIndex || !Array.isArray(rawIndex.accounts)) {
    throw new ProviderAccountError(404, "account_not_found", `Account "${safeId}" not found`);
  }
  if (rawIndex.current_account_id === safeId && !opts.force) {
    throw new ProviderAccountError(
      409,
      "cannot_delete_active",
      "Cannot remove the currently active Antigravity account; switch accounts first",
    );
  }
  const existed = (rawIndex.accounts as RawAgyIndexEntry[]).some((entry) => entry?.id === safeId);
  if (!existed) {
    throw new ProviderAccountError(404, "account_not_found", `Account "${safeId}" not found`);
  }
  const accountPath = path.join(paths.accountsDir, `${safeId}.json`);
  if (fs.existsSync(accountPath)) fs.unlinkSync(accountPath);

  const nextEntries = (rawIndex.accounts as RawAgyIndexEntry[]).filter((entry) => entry?.id !== safeId);
  atomicWritePrivateFile(
    paths.indexPath,
    JSON.stringify(
      {
        ...rawIndex,
        current_account_id:
          rawIndex.current_account_id === safeId ? null : rawIndex.current_account_id ?? null,
        accounts: nextEntries,
      },
      null,
      2,
    ),
    0o600,
  );
  return listAgyAccounts(opts);
}

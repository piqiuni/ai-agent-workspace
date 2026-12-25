import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseJsonStripBom } from "../jsonBom.js";
import { env } from "../env.js";
import { sniffCodexRolloutRateLimits } from "../usage/subscriptionQuota.js";
import { sniffCodexRolloutDetailsAsync } from "../usage/codexRolloutSniff.js";
import { atomicWritePrivateFile } from "./agyAccounts.js";
import {
  ProviderAccountError,
  type CodexAccountSummary,
  type CodexAccountsOverview,
} from "./types.js";

export interface CodexAccountsOptions {
  codexHome?: string;
  vaultDir?: string;
  dataDir?: string;
  now?: number;
  signal?: AbortSignal;
  /** Internal option used by the async list path to avoid a second sync scan. */
  skipRateLimitSniff?: boolean;
}

interface CodexVaultIndexEntry {
  id: string;
  label: string;
  email: string | null;
  authMode: "chatgpt-oauth" | "api-key";
  planType: string | null;
  accountId: string | null;
  maskedSecret: string | null;
  fingerprint: string;
  createdAt: number;
  lastUsedAt: number | null;
}

interface CodexVaultIndex {
  version: number;
  activeId: string | null;
  accounts: CodexVaultIndexEntry[];
}

const VALID_ID_RE = /^[A-Za-z0-9._-]+$/;

function resolveCodexPaths(opts: CodexAccountsOptions = {}) {
  const codexHome = opts.codexHome ?? process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
  const vaultDir =
    opts.vaultDir ??
    path.join(opts.dataDir ?? env.dataDir, "provider-accounts", "codex");
  return {
    codexHome,
    authPath: path.join(codexHome, "auth.json"),
    vaultDir,
    backupsDir: path.join(vaultDir, "backups"),
    indexPath: path.join(vaultDir, "accounts.json"),
  };
}

function readJsonSafe(filePath: string): unknown {
  if (!fs.existsSync(filePath)) return null;
  try {
    return parseJsonStripBom(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function maskApiKey(key: string): string {
  const trimmed = key.trim();
  if (trimmed.length <= 8) return "****";
  const prefix = trimmed.startsWith("sk-") ? "sk-..." : "...";
  return `${prefix}${trimmed.slice(-4)}`;
}

function decodeJwtMetadata(jwt: string): {
  email: string | null;
  planType: string | null;
  accountId: string | null;
} {
  try {
    const parts = jwt.split(".");
    if (parts.length < 2) return { email: null, planType: null, accountId: null };
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    const authNs =
      payload["https://api.openai.com/auth"] &&
      typeof payload["https://api.openai.com/auth"] === "object"
        ? (payload["https://api.openai.com/auth"] as Record<string, unknown>)
        : null;
    const email =
      typeof payload.email === "string" && payload.email.trim() ? payload.email.trim() : null;
    const planType =
      authNs && typeof authNs.chatgpt_plan_type === "string"
        ? authNs.chatgpt_plan_type
        : typeof payload.chatgpt_plan_type === "string"
          ? payload.chatgpt_plan_type
          : null;
    const accountId =
      authNs && typeof authNs.chatgpt_account_id === "string"
        ? authNs.chatgpt_account_id
        : null;
    return { email, planType, accountId };
  } catch {
    return { email: null, planType: null, accountId: null };
  }
}

function parseCodexAuthMetadata(raw: Record<string, unknown>): {
  authMode: "chatgpt-oauth" | "api-key";
  email: string | null;
  planType: string | null;
  accountId: string | null;
  maskedSecret: string | null;
  fingerprint: string;
} {
  const apiKey = typeof raw.OPENAI_API_KEY === "string" ? raw.OPENAI_API_KEY.trim() : "";
  const tokens =
    raw.tokens && typeof raw.tokens === "object" && !Array.isArray(raw.tokens)
      ? (raw.tokens as Record<string, unknown>)
      : null;

  if (tokens && (typeof tokens.id_token === "string" || typeof tokens.access_token === "string")) {
    const idMeta =
      typeof tokens.id_token === "string" ? decodeJwtMetadata(tokens.id_token) : null;
    const accessMeta =
      typeof tokens.access_token === "string" ? decodeJwtMetadata(tokens.access_token) : null;
    const email = idMeta?.email ?? accessMeta?.email ?? null;
    const planType = idMeta?.planType ?? accessMeta?.planType ?? null;
    const accountId =
      (typeof tokens.account_id === "string" && tokens.account_id) ||
      idMeta?.accountId ||
      accessMeta?.accountId ||
      null;
    const basis = `oauth:${accountId ?? ""}:${email ?? ""}:${String(tokens.id_token ?? tokens.access_token ?? "")}`;
    const fingerprint = crypto.createHash("sha256").update(basis).digest("hex").slice(0, 24);
    return {
      authMode: "chatgpt-oauth",
      email,
      planType,
      accountId,
      maskedSecret: null,
      fingerprint,
    };
  }

  if (apiKey) {
    const fingerprint = crypto
      .createHash("sha256")
      .update(`apikey:${apiKey}`)
      .digest("hex")
      .slice(0, 24);
    return {
      authMode: "api-key",
      email: null,
      planType: null,
      accountId: null,
      maskedSecret: maskApiKey(apiKey),
      fingerprint,
    };
  }

  throw new ProviderAccountError(
    400,
    "invalid_codex_auth",
    "Codex auth.json contains neither ChatGPT OAuth tokens nor OPENAI_API_KEY",
  );
}

function loadVaultIndex(indexPath: string): CodexVaultIndex {
  const parsed = readJsonSafe(indexPath) as Partial<CodexVaultIndex> | null;
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.accounts)) {
    return { version: 1, activeId: null, accounts: [] };
  }
  return {
    version: 1,
    activeId: typeof parsed.activeId === "string" ? parsed.activeId : null,
    accounts: parsed.accounts.filter((entry): entry is CodexVaultIndexEntry =>
      Boolean(entry && typeof entry === "object" && typeof entry.id === "string"),
    ),
  };
}

function saveVaultIndex(vaultDir: string, indexPath: string, index: CodexVaultIndex): void {
  fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
  atomicWritePrivateFile(indexPath, JSON.stringify(index, null, 2), 0o600);
}

function assertValidId(accountId: string): string {
  const clean = String(accountId ?? "").trim();
  if (!clean || !VALID_ID_RE.test(clean) || clean.includes("..")) {
    throw new ProviderAccountError(400, "invalid_account_id", "Invalid Codex account ID");
  }
  return clean;
}

export function listCodexAccounts(opts: CodexAccountsOptions = {}): CodexAccountsOverview {
  const paths = resolveCodexPaths(opts);
  const index = loadVaultIndex(paths.indexPath);
  const currentRaw = readJsonSafe(paths.authPath) as Record<string, unknown> | null;

  let currentFingerprint: string | null = null;
  let currentPresent = false;
  if (currentRaw && typeof currentRaw === "object" && !Array.isArray(currentRaw)) {
    try {
      const meta = parseCodexAuthMetadata(currentRaw);
      currentFingerprint = meta.fingerprint;
      currentPresent = true;
    } catch {
      currentPresent = false;
    }
  }

  const remainingFromWindow = (win: { usedPercent: number | null } | null | undefined): number | null => {
    if (!win || win.usedPercent === null || !Number.isFinite(win.usedPercent)) return null;
    return Math.max(0, Math.min(100, Math.round((100 - win.usedPercent) * 10) / 10));
  };
  const rateLimitMeta = currentPresent && !opts.skipRateLimitSniff
    ? sniffCodexRolloutRateLimits({ codexHome: paths.codexHome, now: opts.now })
    : null;
  const activeLimits =
    rateLimitMeta && (rateLimitMeta.primary || rateLimitMeta.secondary)
      ? {
          primaryRemainingPercent: remainingFromWindow(rateLimitMeta.primary),
          primaryResetsAt: rateLimitMeta.primary?.resetsAt ?? null,
          secondaryRemainingPercent: remainingFromWindow(rateLimitMeta.secondary),
          secondaryResetsAt: rateLimitMeta.secondary?.resetsAt ?? null,
          sampledAt: rateLimitMeta.sampledAt,
        }
      : null;

  let activeId: string | null = null;
  const accounts: CodexAccountSummary[] = index.accounts.map((entry) => {
    const isActive = Boolean(currentFingerprint && entry.fingerprint === currentFingerprint);
    if (isActive && !activeId) activeId = entry.id;
    return {
      id: entry.id,
      label: entry.label,
      email: entry.email,
      authMode: entry.authMode,
      planType: entry.planType,
      accountId: entry.accountId,
      maskedSecret: entry.maskedSecret,
      isActive,
      createdAt: entry.createdAt,
      lastUsedAt: entry.lastUsedAt,
      rateLimits: isActive ? activeLimits : null,
    };
  });

  return { currentPresent, activeAccountId: activeId, accounts };
}

export async function listCodexAccountsAsync(
  opts: CodexAccountsOptions = {},
): Promise<CodexAccountsOverview> {
  const base = listCodexAccounts({ ...opts, skipRateLimitSniff: true });
  if (!base.currentPresent) return base;
  const paths = resolveCodexPaths(opts);
  const details = await sniffCodexRolloutDetailsAsync({
    codexHome: paths.codexHome,
    now: opts.now,
    signal: opts.signal,
  });
  const rateLimitMeta = details.snapshot;
  const remaining = (usedPercent: number | null | undefined): number | null =>
    typeof usedPercent === "number" && Number.isFinite(usedPercent)
      ? Math.max(0, Math.min(100, Math.round((100 - usedPercent) * 10) / 10))
      : null;
  const activeLimits =
    rateLimitMeta && (rateLimitMeta.primary || rateLimitMeta.secondary)
      ? {
          primaryRemainingPercent: remaining(rateLimitMeta.primary?.usedPercent),
          primaryResetsAt: rateLimitMeta.primary?.resetsAt ?? null,
          secondaryRemainingPercent: remaining(rateLimitMeta.secondary?.usedPercent),
          secondaryResetsAt: rateLimitMeta.secondary?.resetsAt ?? null,
          sampledAt: rateLimitMeta.sampledAt,
        }
      : null;
  return {
    ...base,
    accounts: base.accounts.map((account) =>
      account.isActive ? { ...account, rateLimits: activeLimits } : account,
    ),
  };
}

export function snapshotCurrentCodexAccount(
  label?: string,
  opts: CodexAccountsOptions = {},
): CodexAccountsOverview {
  const paths = resolveCodexPaths(opts);
  const now = opts.now ?? Date.now();
  const currentRaw = readJsonSafe(paths.authPath) as Record<string, unknown> | null;
  if (!currentRaw || typeof currentRaw !== "object" || Array.isArray(currentRaw)) {
    throw new ProviderAccountError(
      404,
      "no_current_auth",
      "No current ~/.codex/auth.json credential found to snapshot",
    );
  }
  const meta = parseCodexAuthMetadata(currentRaw);
  const index = loadVaultIndex(paths.indexPath);
  const existing = index.accounts.find((entry) => entry.fingerprint === meta.fingerprint);
  const id = existing?.id ?? `codex-${crypto.randomUUID().slice(0, 8)}`;
  const resolvedLabel =
    label?.trim() ||
    existing?.label ||
    meta.email ||
    (meta.maskedSecret ? `API Key (${meta.maskedSecret})` : "ChatGPT Account");

  fs.mkdirSync(paths.vaultDir, { recursive: true, mode: 0o700 });
  atomicWritePrivateFile(
    path.join(paths.vaultDir, `${id}.json`),
    JSON.stringify(currentRaw, null, 2),
    0o600,
  );

  const entry: CodexVaultIndexEntry = {
    id,
    label: resolvedLabel,
    email: meta.email,
    authMode: meta.authMode,
    planType: meta.planType,
    accountId: meta.accountId,
    maskedSecret: meta.maskedSecret,
    fingerprint: meta.fingerprint,
    createdAt: existing?.createdAt ?? now,
    lastUsedAt: now,
  };
  const nextAccounts = [
    ...index.accounts.filter((item) => item.id !== id),
    entry,
  ];
  saveVaultIndex(paths.vaultDir, paths.indexPath, {
    version: 1,
    activeId: id,
    accounts: nextAccounts,
  });
  return listCodexAccounts({ ...opts, skipRateLimitSniff: true });
}

export function addCodexApiKeyAccount(
  input: { label?: string; apiKey: string },
  opts: CodexAccountsOptions = {},
): CodexAccountsOverview {
  const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  if (!apiKey || apiKey.length < 10) {
    throw new ProviderAccountError(400, "invalid_api_key", "Please provide a valid OpenAI/Codex API key");
  }
  const paths = resolveCodexPaths(opts);
  const now = opts.now ?? Date.now();
  const payload = { OPENAI_API_KEY: apiKey };
  const meta = parseCodexAuthMetadata(payload);
  const index = loadVaultIndex(paths.indexPath);
  const existing = index.accounts.find((entry) => entry.fingerprint === meta.fingerprint);
  const id = existing?.id ?? `codex-${crypto.randomUUID().slice(0, 8)}`;
  const resolvedLabel =
    input.label?.trim() || existing?.label || `API Key (${meta.maskedSecret ?? "saved"})`;

  fs.mkdirSync(paths.vaultDir, { recursive: true, mode: 0o700 });
  atomicWritePrivateFile(
    path.join(paths.vaultDir, `${id}.json`),
    JSON.stringify(payload, null, 2),
    0o600,
  );

  const entry: CodexVaultIndexEntry = {
    id,
    label: resolvedLabel,
    email: null,
    authMode: "api-key",
    planType: null,
    accountId: null,
    maskedSecret: meta.maskedSecret,
    fingerprint: meta.fingerprint,
    createdAt: existing?.createdAt ?? now,
    lastUsedAt: existing?.lastUsedAt ?? null,
  };
  saveVaultIndex(paths.vaultDir, paths.indexPath, {
    version: 1,
    activeId: index.activeId,
    accounts: [...index.accounts.filter((item) => item.id !== id), entry],
  });
  return listCodexAccounts({ ...opts, skipRateLimitSniff: true });
}

export function switchCodexAccount(
  accountId: string,
  opts: CodexAccountsOptions = {},
): CodexAccountsOverview & { backedUpPrevious: boolean } {
  const safeId = assertValidId(accountId);
  const paths = resolveCodexPaths(opts);
  const now = opts.now ?? Date.now();
  const index = loadVaultIndex(paths.indexPath);
  const targetEntry = index.accounts.find((entry) => entry.id === safeId);
  const targetPath = path.join(paths.vaultDir, `${safeId}.json`);
  const targetRaw = readJsonSafe(targetPath);

  if (!targetEntry || !targetRaw || typeof targetRaw !== "object" || Array.isArray(targetRaw)) {
    throw new ProviderAccountError(404, "account_not_found", `Codex account "${safeId}" not found in vault`);
  }

  // Mandatory auto-backup of current ~/.codex/auth.json before overwriting!
  let backedUpPrevious = false;
  if (fs.existsSync(paths.authPath)) {
    const prevContent = fs.readFileSync(paths.authPath, "utf8");
    atomicWritePrivateFile(
      path.join(paths.backupsDir, `pre-switch-backup-${now}.json`),
      prevContent,
      0o600,
    );
    backedUpPrevious = true;
  }

  atomicWritePrivateFile(paths.authPath, JSON.stringify(targetRaw, null, 2), 0o600);
  const nextAccounts = index.accounts.map((entry) =>
    entry.id === safeId ? { ...entry, lastUsedAt: now } : entry,
  );
  saveVaultIndex(paths.vaultDir, paths.indexPath, {
    version: 1,
    activeId: safeId,
    accounts: nextAccounts,
  });
  return {
    ...listCodexAccounts({ ...opts, skipRateLimitSniff: true }),
    backedUpPrevious,
  };
}

export function renameCodexAccount(
  accountId: string,
  label: string,
  opts: CodexAccountsOptions = {},
): CodexAccountsOverview {
  const safeId = assertValidId(accountId);
  const cleanLabel = String(label ?? "").trim();
  if (!cleanLabel) {
    throw new ProviderAccountError(400, "invalid_label", "Account label cannot be empty");
  }
  const paths = resolveCodexPaths(opts);
  const index = loadVaultIndex(paths.indexPath);
  const found = index.accounts.some((entry) => entry.id === safeId);
  if (!found) {
    throw new ProviderAccountError(404, "account_not_found", `Codex account "${safeId}" not found`);
  }
  saveVaultIndex(paths.vaultDir, paths.indexPath, {
    ...index,
    accounts: index.accounts.map((entry) =>
      entry.id === safeId ? { ...entry, label: cleanLabel.slice(0, 80) } : entry,
    ),
  });
  return listCodexAccounts({ ...opts, skipRateLimitSniff: true });
}

export function deleteCodexAccount(
  accountId: string,
  opts: CodexAccountsOptions & { force?: boolean } = {},
): CodexAccountsOverview {
  const safeId = assertValidId(accountId);
  const paths = resolvePathsForDelete(opts);
  const overview = listCodexAccounts({ ...opts, skipRateLimitSniff: true });
  if (overview.activeAccountId === safeId && !opts.force) {
    throw new ProviderAccountError(
      409,
      "cannot_delete_active",
      "Cannot remove the currently active Codex account; switch accounts first",
    );
  }
  const index = loadVaultIndex(paths.indexPath);
  if (!index.accounts.some((entry) => entry.id === safeId)) {
    throw new ProviderAccountError(404, "account_not_found", `Codex account "${safeId}" not found`);
  }
  const targetPath = path.join(paths.vaultDir, `${safeId}.json`);
  if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
  saveVaultIndex(paths.vaultDir, paths.indexPath, {
    ...index,
    activeId: index.activeId === safeId ? null : index.activeId,
    accounts: index.accounts.filter((entry) => entry.id !== safeId),
  });
  return listCodexAccounts({ ...opts, skipRateLimitSniff: true });
}

function resolvePathsForDelete(opts: CodexAccountsOptions = {}) {
  return resolveCodexPaths(opts);
}

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { env } from "../env.js";
import { parseJsonStripBom } from "../jsonBom.js";
import { atomicWritePrivateFile } from "./agyAccounts.js";
import { ProviderAccountError } from "./types.js";

export type ClaudeAuthMode = "claude-oauth" | "relay";
export type ClaudeAuthEnvField = "ANTHROPIC_AUTH_TOKEN" | "ANTHROPIC_API_KEY";

export interface ClaudeRelayMetadata {
  baseUrl: string;
  authField: ClaudeAuthEnvField;
  defaultModel: string | null;
}

export interface ClaudeAccountSummary {
  id: string;
  label: string;
  email: string | null;
  authMode: ClaudeAuthMode;
  maskedSecret: string | null;
  relay: ClaudeRelayMetadata | null;
  syncedModelGateway: boolean;
  syncedRelayQuota: boolean;
  isActive: boolean;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface ClaudeAccountsOverview {
  currentPresent: boolean;
  activeAccountId: string | null;
  accounts: ClaudeAccountSummary[];
}

export interface ClaudeAccountsOptions {
  claudeHome?: string;
  vaultDir?: string;
  dataDir?: string;
  now?: number;
}

interface ClaudeVaultIndexEntry {
  id: string;
  label: string;
  email: string | null;
  authMode: ClaudeAuthMode;
  maskedSecret: string | null;
  relay: ClaudeRelayMetadata | null;
  syncedModelGateway?: boolean;
  syncedRelayQuota?: boolean;
  fingerprint: string;
  createdAt: number;
  lastUsedAt: number | null;
}

interface ClaudeVaultIndex {
  version: number;
  activeId: string | null;
  accounts: ClaudeVaultIndexEntry[];
}

const VALID_ID_RE = /^[A-Za-z0-9._-]+$/;

function resolveClaudePaths(opts: ClaudeAccountsOptions = {}) {
  const claudeHome =
    opts.claudeHome ?? process.env.CLAUDE_CONFIG_DIR?.trim() ?? path.join(os.homedir(), ".claude");
  const vaultDir =
    opts.vaultDir ?? path.join(opts.dataDir ?? env.dataDir, "provider-accounts", "claude");
  return {
    claudeHome,
    settingsPath: path.join(claudeHome, "settings.json"),
    credentialsPath: path.join(claudeHome, ".credentials.json"),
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

function maskSecret(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= 8) return "****";
  const prefix = trimmed.startsWith("sk-") ? "sk-..." : "...";
  return `${prefix}${trimmed.slice(-4)}`;
}

function assertValidId(accountId: string): string {
  const clean = String(accountId ?? "").trim();
  if (!clean || !VALID_ID_RE.test(clean) || clean.includes("..")) {
    throw new ProviderAccountError(400, "invalid_account_id", "Invalid Claude account ID");
  }
  return clean;
}

export function validateRelayBaseUrl(raw: unknown): string {
  const value = String(raw ?? "").trim();
  if (!value || value.length > 512 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new ProviderAccountError(400, "invalid_base_url", "Please provide a valid relay base URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ProviderAccountError(400, "invalid_base_url", "Relay base URL is not a valid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ProviderAccountError(400, "invalid_base_url", "Relay base URL must use http:// or https://");
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new ProviderAccountError(
      400,
      "invalid_base_url",
      "Relay base URL must not contain embedded credentials or fragments",
    );
  }
  return parsed.toString().replace(/\/+$/, "");
}

function loadVaultIndex(indexPath: string): ClaudeVaultIndex {
  const parsed = readJsonSafe(indexPath) as Partial<ClaudeVaultIndex> | null;
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.accounts)) {
    return { version: 1, activeId: null, accounts: [] };
  }
  return {
    version: 1,
    activeId: typeof parsed.activeId === "string" ? parsed.activeId : null,
    accounts: parsed.accounts.filter((entry): entry is ClaudeVaultIndexEntry =>
      Boolean(entry && typeof entry === "object" && typeof entry.id === "string"),
    ),
  };
}

function saveVaultIndex(vaultDir: string, indexPath: string, index: ClaudeVaultIndex): void {
  fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
  atomicWritePrivateFile(indexPath, JSON.stringify(index, null, 2), 0o600);
}

function readSettingsEnv(settingsPath: string): {
  raw: Record<string, unknown>;
  envObj: Record<string, unknown>;
} {
  const parsed = readJsonSafe(settingsPath);
  const raw =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? ({ ...(parsed as Record<string, unknown>) })
      : {};
  const envObj =
    raw.env && typeof raw.env === "object" && !Array.isArray(raw.env)
      ? ({ ...(raw.env as Record<string, unknown>) })
      : {};
  return { raw, envObj };
}

function relayFingerprint(baseUrl: string, authField: ClaudeAuthEnvField, apiKey: string): string {
  return crypto
    .createHash("sha256")
    .update(`claude-relay:${baseUrl}:${authField}:${apiKey}`)
    .digest("hex")
    .slice(0, 24);
}

function oauthFingerprint(rawCreds: Record<string, unknown>): string {
  const oauth =
    rawCreds.claudeAiOauth && typeof rawCreds.claudeAiOauth === "object"
      ? (rawCreds.claudeAiOauth as Record<string, unknown>)
      : null;
  const basis = JSON.stringify({
    email:
      (rawCreds.oauthAccount as Record<string, unknown> | undefined)?.emailAddress ??
      rawCreds.email ??
      null,
    accessToken: oauth?.accessToken ?? rawCreds.accessToken ?? rawCreds.apiKey ?? null,
    refreshToken: oauth?.refreshToken ?? null,
  });
  return crypto.createHash("sha256").update(`claude-oauth:${basis}`).digest("hex").slice(0, 24);
}

function extractOAuthEmail(rawCreds: Record<string, unknown>): string | null {
  const acct =
    rawCreds.oauthAccount && typeof rawCreds.oauthAccount === "object"
      ? (rawCreds.oauthAccount as Record<string, unknown>)
      : null;
  if (acct && typeof acct.emailAddress === "string" && acct.emailAddress.trim()) {
    return acct.emailAddress.trim();
  }
  if (typeof rawCreds.email === "string" && rawCreds.email.trim()) {
    return rawCreds.email.trim();
  }
  return null;
}

function detectCurrentFingerprint(paths: ReturnType<typeof resolveClaudePaths>): {
  present: boolean;
  fingerprint: string | null;
} {
  const { envObj } = readSettingsEnv(paths.settingsPath);
  const baseUrl =
    typeof envObj.ANTHROPIC_BASE_URL === "string" ? envObj.ANTHROPIC_BASE_URL.trim().replace(/\/+$/, "") : "";
  const authToken =
    typeof envObj.ANTHROPIC_AUTH_TOKEN === "string" ? envObj.ANTHROPIC_AUTH_TOKEN.trim() : "";
  const apiKey = typeof envObj.ANTHROPIC_API_KEY === "string" ? envObj.ANTHROPIC_API_KEY.trim() : "";
  if (baseUrl && (authToken || apiKey)) {
    const field: ClaudeAuthEnvField = authToken ? "ANTHROPIC_AUTH_TOKEN" : "ANTHROPIC_API_KEY";
    const key = authToken || apiKey;
    return { present: true, fingerprint: relayFingerprint(baseUrl, field, key) };
  }
  const credsRaw = readJsonSafe(paths.credentialsPath);
  if (credsRaw && typeof credsRaw === "object" && !Array.isArray(credsRaw)) {
    return { present: true, fingerprint: oauthFingerprint(credsRaw as Record<string, unknown>) };
  }
  return { present: false, fingerprint: null };
}

export function listClaudeAccounts(opts: ClaudeAccountsOptions = {}): ClaudeAccountsOverview {
  const paths = resolveClaudePaths(opts);
  const index = loadVaultIndex(paths.indexPath);
  const current = detectCurrentFingerprint(paths);

  let activeId: string | null = null;
  const accounts: ClaudeAccountSummary[] = index.accounts.map((entry) => {
    const isActive = Boolean(current.fingerprint && entry.fingerprint === current.fingerprint);
    if (isActive && !activeId) activeId = entry.id;
    return {
      id: entry.id,
      label: entry.label,
      email: entry.email,
      authMode: entry.authMode,
      maskedSecret: entry.maskedSecret,
      relay: entry.relay ?? null,
      syncedModelGateway: Boolean(entry.syncedModelGateway),
      syncedRelayQuota: Boolean(entry.syncedRelayQuota),
      isActive,
      createdAt: entry.createdAt,
      lastUsedAt: entry.lastUsedAt,
    };
  });

  return { currentPresent: current.present, activeAccountId: activeId, accounts };
}

export function snapshotCurrentClaudeAccount(
  label?: string,
  opts: ClaudeAccountsOptions = {},
): ClaudeAccountsOverview {
  const paths = resolveClaudePaths(opts);
  const now = opts.now ?? Date.now();
  const { envObj } = readSettingsEnv(paths.settingsPath);
  const baseUrl =
    typeof envObj.ANTHROPIC_BASE_URL === "string" ? envObj.ANTHROPIC_BASE_URL.trim().replace(/\/+$/, "") : "";
  const authToken =
    typeof envObj.ANTHROPIC_AUTH_TOKEN === "string" ? envObj.ANTHROPIC_AUTH_TOKEN.trim() : "";
  const apiKey = typeof envObj.ANTHROPIC_API_KEY === "string" ? envObj.ANTHROPIC_API_KEY.trim() : "";

  const index = loadVaultIndex(paths.indexPath);
  fs.mkdirSync(paths.vaultDir, { recursive: true, mode: 0o700 });

  if (baseUrl && (authToken || apiKey)) {
    const authField: ClaudeAuthEnvField = authToken ? "ANTHROPIC_AUTH_TOKEN" : "ANTHROPIC_API_KEY";
    const key = authToken || apiKey;
    const defaultModel =
      typeof envObj.ANTHROPIC_MODEL === "string" && envObj.ANTHROPIC_MODEL.trim()
        ? envObj.ANTHROPIC_MODEL.trim()
        : null;
    const fp = relayFingerprint(baseUrl, authField, key);
    const existing = index.accounts.find((entry) => entry.fingerprint === fp);
    const id = existing?.id ?? `claude-${crypto.randomUUID().slice(0, 8)}`;
    const resolvedLabel = label?.trim() || existing?.label || `Claude Relay (${new URL(baseUrl).host})`;
    atomicWritePrivateFile(
      path.join(paths.vaultDir, `${id}.json`),
      JSON.stringify({ authMode: "relay", baseUrl, authField, apiKey, defaultModel }, null, 2),
      0o600,
    );
    const entry: ClaudeVaultIndexEntry = {
      id,
      label: resolvedLabel.slice(0, 80),
      email: null,
      authMode: "relay",
      maskedSecret: maskSecret(key),
      relay: { baseUrl, authField, defaultModel },
      syncedModelGateway: existing?.syncedModelGateway,
      syncedRelayQuota: existing?.syncedRelayQuota,
      fingerprint: fp,
      createdAt: existing?.createdAt ?? now,
      lastUsedAt: now,
    };
    saveVaultIndex(paths.vaultDir, paths.indexPath, {
      version: 1,
      activeId: id,
      accounts: [...index.accounts.filter((item) => item.id !== id), entry],
    });
    return listClaudeAccounts(opts);
  }

  const credsRaw = readJsonSafe(paths.credentialsPath) as Record<string, unknown> | null;
  if (!credsRaw || typeof credsRaw !== "object" || Array.isArray(credsRaw)) {
    throw new ProviderAccountError(
      404,
      "no_current_auth",
      "No current ~/.claude/.credentials.json or relay settings found to snapshot",
    );
  }
  const email = extractOAuthEmail(credsRaw);
  const fp = oauthFingerprint(credsRaw);
  const existing = index.accounts.find((entry) => entry.fingerprint === fp);
  const id = existing?.id ?? `claude-${crypto.randomUUID().slice(0, 8)}`;
  const resolvedLabel = label?.trim() || existing?.label || email || "Claude OAuth Account";
  atomicWritePrivateFile(
    path.join(paths.vaultDir, `${id}.json`),
    JSON.stringify({ authMode: "claude-oauth", credentials: credsRaw }, null, 2),
    0o600,
  );
  const entry: ClaudeVaultIndexEntry = {
    id,
    label: resolvedLabel.slice(0, 80),
    email,
    authMode: "claude-oauth",
    maskedSecret: null,
    relay: null,
    fingerprint: fp,
    createdAt: existing?.createdAt ?? now,
    lastUsedAt: now,
  };
  saveVaultIndex(paths.vaultDir, paths.indexPath, {
    version: 1,
    activeId: id,
    accounts: [...index.accounts.filter((item) => item.id !== id), entry],
  });
  return listClaudeAccounts(opts);
}

export interface AddClaudeRelayInput {
  label?: string;
  baseUrl: string;
  apiKey: string;
  authField?: ClaudeAuthEnvField;
  defaultModel?: string | null;
  syncModelGateway?: boolean;
  syncRelayQuota?: boolean;
}

export function addClaudeRelayAccount(
  input: AddClaudeRelayInput,
  opts: ClaudeAccountsOptions = {},
): { overview: ClaudeAccountsOverview; accountId: string } {
  const baseUrl = validateRelayBaseUrl(input.baseUrl);
  const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  if (!apiKey || apiKey.length < 8 || /[\u0000-\u001f\u007f]/.test(apiKey)) {
    throw new ProviderAccountError(400, "invalid_api_key", "Please provide a valid Anthropic relay token/key");
  }
  const authField: ClaudeAuthEnvField =
    input.authField === "ANTHROPIC_API_KEY" ? "ANTHROPIC_API_KEY" : "ANTHROPIC_AUTH_TOKEN";
  const defaultModel =
    typeof input.defaultModel === "string" && input.defaultModel.trim()
      ? input.defaultModel.trim().slice(0, 120)
      : null;

  const paths = resolveClaudePaths(opts);
  const now = opts.now ?? Date.now();
  const fp = relayFingerprint(baseUrl, authField, apiKey);
  const index = loadVaultIndex(paths.indexPath);
  const existing = index.accounts.find((entry) => entry.fingerprint === fp);
  const id = existing?.id ?? `claude-${crypto.randomUUID().slice(0, 8)}`;
  const resolvedLabel = (
    input.label?.trim() ||
    existing?.label ||
    `Claude Relay (${new URL(baseUrl).host})`
  ).slice(0, 80);

  fs.mkdirSync(paths.vaultDir, { recursive: true, mode: 0o700 });
  atomicWritePrivateFile(
    path.join(paths.vaultDir, `${id}.json`),
    JSON.stringify({ authMode: "relay", baseUrl, authField, apiKey, defaultModel }, null, 2),
    0o600,
  );
  const entry: ClaudeVaultIndexEntry = {
    id,
    label: resolvedLabel,
    email: null,
    authMode: "relay",
    maskedSecret: maskSecret(apiKey),
    relay: { baseUrl, authField, defaultModel },
    syncedModelGateway: input.syncModelGateway ?? existing?.syncedModelGateway ?? false,
    syncedRelayQuota: input.syncRelayQuota ?? existing?.syncedRelayQuota ?? false,
    fingerprint: fp,
    createdAt: existing?.createdAt ?? now,
    lastUsedAt: existing?.lastUsedAt ?? null,
  };
  saveVaultIndex(paths.vaultDir, paths.indexPath, {
    version: 1,
    activeId: index.activeId,
    accounts: [...index.accounts.filter((item) => item.id !== id), entry],
  });
  return { overview: listClaudeAccounts(opts), accountId: id };
}

export function switchClaudeAccount(
  accountId: string,
  opts: ClaudeAccountsOptions = {},
): ClaudeAccountsOverview & { backedUpPrevious: boolean } {
  const safeId = assertValidId(accountId);
  const paths = resolveClaudePaths(opts);
  const now = opts.now ?? Date.now();
  const index = loadVaultIndex(paths.indexPath);
  const targetEntry = index.accounts.find((entry) => entry.id === safeId);
  const targetRaw = readJsonSafe(path.join(paths.vaultDir, `${safeId}.json`)) as Record<
    string,
    unknown
  > | null;
  if (!targetEntry || !targetRaw) {
    throw new ProviderAccountError(404, "account_not_found", `Claude account "${safeId}" not found in vault`);
  }

  let backedUpPrevious = false;
  if (fs.existsSync(paths.settingsPath)) {
    const prevSettings = fs.readFileSync(paths.settingsPath, "utf8");
    atomicWritePrivateFile(
      path.join(paths.backupsDir, `pre-switch-settings-${now}.json`),
      prevSettings,
      0o600,
    );
    backedUpPrevious = true;
  }

  const { raw: settingsRaw, envObj } = readSettingsEnv(paths.settingsPath);
  const nextEnv: Record<string, unknown> = { ...envObj };

  if (targetRaw.authMode === "relay") {
    const baseUrl = String(targetRaw.baseUrl ?? "").trim();
    const apiKey = String(targetRaw.apiKey ?? "").trim();
    const authField: ClaudeAuthEnvField =
      targetRaw.authField === "ANTHROPIC_API_KEY" ? "ANTHROPIC_API_KEY" : "ANTHROPIC_AUTH_TOKEN";
    const defaultModel =
      typeof targetRaw.defaultModel === "string" && targetRaw.defaultModel.trim()
        ? targetRaw.defaultModel.trim()
        : null;
    delete nextEnv.ANTHROPIC_AUTH_TOKEN;
    delete nextEnv.ANTHROPIC_API_KEY;
    delete nextEnv.ANTHROPIC_MODEL;
    nextEnv.ANTHROPIC_BASE_URL = baseUrl;
    nextEnv[authField] = apiKey;
    if (defaultModel) nextEnv.ANTHROPIC_MODEL = defaultModel;
    atomicWritePrivateFile(
      paths.settingsPath,
      JSON.stringify({ ...settingsRaw, env: nextEnv }, null, 2),
      0o600,
    );
  } else {
    if (fs.existsSync(paths.credentialsPath)) {
      const prevCreds = fs.readFileSync(paths.credentialsPath, "utf8");
      atomicWritePrivateFile(
        path.join(paths.backupsDir, `pre-switch-credentials-${now}.json`),
        prevCreds,
        0o600,
      );
      backedUpPrevious = true;
    }
    const creds = targetRaw.credentials;
    if (!creds || typeof creds !== "object" || Array.isArray(creds)) {
      throw new ProviderAccountError(500, "corrupt_vault_entry", "Stored Claude OAuth snapshot is invalid");
    }
    atomicWritePrivateFile(paths.credentialsPath, JSON.stringify(creds, null, 2), 0o600);
    delete nextEnv.ANTHROPIC_BASE_URL;
    delete nextEnv.ANTHROPIC_AUTH_TOKEN;
    delete nextEnv.ANTHROPIC_API_KEY;
    delete nextEnv.ANTHROPIC_MODEL;
    const nextSettings: Record<string, unknown> = { ...settingsRaw };
    if (Object.keys(nextEnv).length > 0) nextSettings.env = nextEnv;
    else delete nextSettings.env;
    if (fs.existsSync(paths.settingsPath) || Object.keys(nextSettings).length > 0) {
      atomicWritePrivateFile(paths.settingsPath, JSON.stringify(nextSettings, null, 2), 0o600);
    }
  }

  saveVaultIndex(paths.vaultDir, paths.indexPath, {
    version: 1,
    activeId: safeId,
    accounts: index.accounts.map((entry) =>
      entry.id === safeId ? { ...entry, lastUsedAt: now } : entry,
    ),
  });
  return { ...listClaudeAccounts(opts), backedUpPrevious };
}

export function renameClaudeAccount(
  accountId: string,
  label: string,
  opts: ClaudeAccountsOptions = {},
): ClaudeAccountsOverview {
  const safeId = assertValidId(accountId);
  const cleanLabel = String(label ?? "").trim();
  if (!cleanLabel) {
    throw new ProviderAccountError(400, "invalid_label", "Account label cannot be empty");
  }
  const paths = resolveClaudePaths(opts);
  const index = loadVaultIndex(paths.indexPath);
  if (!index.accounts.some((entry) => entry.id === safeId)) {
    throw new ProviderAccountError(404, "account_not_found", `Claude account "${safeId}" not found`);
  }
  saveVaultIndex(paths.vaultDir, paths.indexPath, {
    ...index,
    accounts: index.accounts.map((entry) =>
      entry.id === safeId ? { ...entry, label: cleanLabel.slice(0, 80) } : entry,
    ),
  });
  return listClaudeAccounts(opts);
}

export function deleteClaudeAccount(
  accountId: string,
  opts: ClaudeAccountsOptions & { force?: boolean } = {},
): ClaudeAccountsOverview {
  const safeId = assertValidId(accountId);
  const paths = resolveClaudePaths(opts);
  const overview = listClaudeAccounts(opts);
  if (overview.activeAccountId === safeId && !opts.force) {
    throw new ProviderAccountError(
      409,
      "cannot_delete_active",
      "Cannot remove the currently active Claude account; switch accounts first",
    );
  }
  const index = loadVaultIndex(paths.indexPath);
  if (!index.accounts.some((entry) => entry.id === safeId)) {
    throw new ProviderAccountError(404, "account_not_found", `Claude account "${safeId}" not found`);
  }
  const targetPath = path.join(paths.vaultDir, `${safeId}.json`);
  if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
  saveVaultIndex(paths.vaultDir, paths.indexPath, {
    ...index,
    activeId: index.activeId === safeId ? null : index.activeId,
    accounts: index.accounts.filter((entry) => entry.id !== safeId),
  });
  return listClaudeAccounts(opts);
}

export function markClaudeAccountSynced(
  accountId: string,
  flags: { modelGateway?: boolean; relayQuota?: boolean },
  opts: ClaudeAccountsOptions = {},
): void {
  const paths = resolveClaudePaths(opts);
  const index = loadVaultIndex(paths.indexPath);
  saveVaultIndex(paths.vaultDir, paths.indexPath, {
    ...index,
    accounts: index.accounts.map((entry) =>
      entry.id === accountId
        ? {
            ...entry,
            syncedModelGateway: flags.modelGateway ?? entry.syncedModelGateway,
            syncedRelayQuota: flags.relayQuota ?? entry.syncedRelayQuota,
          }
        : entry,
    ),
  });
}

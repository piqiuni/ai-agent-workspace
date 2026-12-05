import { PROVIDER_IDS, type ProviderId } from "../contracts.js";
import type { HostConfig } from "../db/hosts.js";
import { validateUsageUserSettings } from "../usage/pricing.js";
import {
  SHA256_HEX_RE,
  assertNoSensitiveData,
  assertVaultByteLimit,
  hasSensitiveStringValue,
  isPlainObject,
  verifyPayloadSha256,
} from "./integrity.js";
import {
  VAULT_MAX_HOSTS,
  VAULT_MAX_PLUGINS,
  VAULT_MAX_WORKSPACES,
  VAULT_SCHEMA_VERSION,
  VaultError,
  type VaultBundleV1,
  type VaultHostEntry,
  type VaultHostKind,
  type VaultPayload,
  type VaultSafeHostConfig,
  type VaultWorkspaceEntry,
} from "./types.js";

const MAX_HOST_PATH_LEN = 1024;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const VALID_HOST_KINDS = new Set<string>(["local", "ssh", "ws", "agent"]);
const ALLOWED_TOP_KEYS = new Set<string>([
  "schemaVersion",
  "exportedAt",
  "appVersion",
  "sha256",
  "payload",
]);
const ALLOWED_PAYLOAD_KEYS = new Set<string>([
  "hosts",
  "usageSettings",
  "plugins",
  "workspaces",
]);
const ALLOWED_HOST_ENTRY_KEYS = new Set<string>(["name", "kind", "config"]);
const ALLOWED_HOST_CONFIG_KEYS = new Set<string>([
  "sshTarget",
  "sshPort",
  "codexSshTransport",
  "wsUrl",
  "codexHome",
  "codexBin",
  "claudeBin",
  "agyBin",
  "claudeHome",
  "proxySocket",
  "agentAlias",
  "providers",
  "enabled",
]);
const ALLOWED_WORKSPACE_KEYS = new Set<string>([
  "name",
  "hostName",
  "cwd",
  "kind",
  "branch",
  "description",
]);

function cleanOptionalText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen || CONTROL_CHAR_RE.test(trimmed)) return undefined;
  if (hasSensitiveStringValue(trimmed)) return undefined;
  return trimmed;
}

/**
 * Strict allowlist sanitizer for exporting HostConfig metadata.
 * Strips SSH key paths, agent tokens/IDs, runtime platform state, and any
 * unexpected or sensitive properties.
 */
export function sanitizeHostConfigForVault(config: HostConfig): VaultHostEntry {
  const safe: VaultSafeHostConfig = {};
  if (config.kind === "ssh") {
    const target = cleanOptionalText(config.sshTarget, 200);
    if (target && /^[A-Za-z0-9_.@:/[\]-]{1,200}$/.test(target)) {
      safe.sshTarget = target;
    }
    if (
      typeof config.sshPort === "number" &&
      Number.isInteger(config.sshPort) &&
      config.sshPort >= 1 &&
      config.sshPort <= 65535
    ) {
      safe.sshPort = config.sshPort;
    }
    if (
      config.codexSshTransport === "proxy" ||
      config.codexSshTransport === "managed-websocket"
    ) {
      safe.codexSshTransport = config.codexSshTransport;
    }
  }
  if (config.kind === "ws") {
    const wsUrl = cleanOptionalText(config.wsUrl, 512);
    if (wsUrl && /^wss?:\/\/[A-Za-z0-9_.:/-]+$/.test(wsUrl)) {
      safe.wsUrl = wsUrl;
    }
  }
  const codexHome = cleanOptionalText(config.codexHome, MAX_HOST_PATH_LEN);
  if (codexHome) safe.codexHome = codexHome;
  const codexBin = cleanOptionalText(config.codexBin, MAX_HOST_PATH_LEN);
  if (codexBin) safe.codexBin = codexBin;
  const claudeBin = cleanOptionalText(config.claudeBin, MAX_HOST_PATH_LEN);
  if (claudeBin) safe.claudeBin = claudeBin;
  const agyBin = cleanOptionalText(config.agyBin, MAX_HOST_PATH_LEN);
  if (agyBin) safe.agyBin = agyBin;
  const claudeHome = cleanOptionalText(config.claudeHome, 400);
  if (claudeHome) safe.claudeHome = claudeHome;
  const proxySocket = cleanOptionalText(config.proxySocket, MAX_HOST_PATH_LEN);
  if (proxySocket) safe.proxySocket = proxySocket;
  const agentAlias = cleanOptionalText(config.agentAlias, 120);
  if (agentAlias) safe.agentAlias = agentAlias;
  if (Array.isArray(config.providers)) {
    const filtered = config.providers.filter(
      (item): item is ProviderId =>
        typeof item === "string" && PROVIDER_IDS.includes(item as ProviderId),
    );
    if (filtered.length > 0) {
      safe.providers = [...new Set(filtered)].sort();
    }
  }
  safe.enabled = config.enabled !== false;

  const cleanName = cleanOptionalText(config.name, 80) ?? "Host";
  const kind: VaultHostKind = VALID_HOST_KINDS.has(config.kind) ? config.kind : "local";
  return { name: cleanName, kind, config: safe };
}

function validateHostEntry(raw: unknown, index: number): VaultHostEntry {
  const loc = `payload.hosts[${index}]`;
  if (!isPlainObject(raw)) {
    throw new VaultError(400, "invalid_schema", `${loc} must be an object`);
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_HOST_ENTRY_KEYS.has(key)) {
      throw new VaultError(400, "invalid_schema", `${loc} contains unknown field "${key}"`);
    }
  }
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name || name.length > 80 || CONTROL_CHAR_RE.test(name)) {
    throw new VaultError(400, "invalid_schema", `${loc}.name is invalid`);
  }
  if (typeof raw.kind !== "string" || !VALID_HOST_KINDS.has(raw.kind)) {
    throw new VaultError(400, "invalid_schema", `${loc}.kind must be local, ssh, ws, or agent`);
  }
  const kind = raw.kind as VaultHostKind;
  if (!isPlainObject(raw.config)) {
    throw new VaultError(400, "invalid_schema", `${loc}.config must be an object`);
  }
  for (const key of Object.keys(raw.config)) {
    if (!ALLOWED_HOST_CONFIG_KEYS.has(key)) {
      throw new VaultError(400, "invalid_schema", `${loc}.config contains unknown field "${key}"`);
    }
  }

  const cfg = raw.config;
  const out: VaultSafeHostConfig = {};
  if (kind === "ssh") {
    const target = typeof cfg.sshTarget === "string" ? cfg.sshTarget.trim() : "";
    if (!/^[A-Za-z0-9_.@:/[\]-]{1,200}$/.test(target)) {
      throw new VaultError(400, "invalid_schema", `${loc}.config.sshTarget is invalid`);
    }
    out.sshTarget = target;
    if (cfg.sshPort !== undefined) {
      if (
        typeof cfg.sshPort !== "number" ||
        !Number.isInteger(cfg.sshPort) ||
        cfg.sshPort < 1 ||
        cfg.sshPort > 65535
      ) {
        throw new VaultError(400, "invalid_schema", `${loc}.config.sshPort is invalid`);
      }
      out.sshPort = cfg.sshPort;
    }
    if (cfg.codexSshTransport !== undefined) {
      if (cfg.codexSshTransport !== "proxy" && cfg.codexSshTransport !== "managed-websocket") {
        throw new VaultError(400, "invalid_schema", `${loc}.config.codexSshTransport is invalid`);
      }
      out.codexSshTransport = cfg.codexSshTransport;
    }
  } else if (kind === "ws") {
    const wsUrl = typeof cfg.wsUrl === "string" ? cfg.wsUrl.trim() : "";
    if (!/^wss?:\/\/[A-Za-z0-9_.:/-]+$/.test(wsUrl)) {
      throw new VaultError(400, "invalid_schema", `${loc}.config.wsUrl is invalid`);
    }
    out.wsUrl = wsUrl;
  }

  for (const [key, maxLen] of [
    ["codexHome", MAX_HOST_PATH_LEN],
    ["codexBin", MAX_HOST_PATH_LEN],
    ["claudeBin", MAX_HOST_PATH_LEN],
    ["agyBin", MAX_HOST_PATH_LEN],
    ["claudeHome", 400],
    ["proxySocket", MAX_HOST_PATH_LEN],
    ["agentAlias", 120],
  ] as const) {
    if (cfg[key] !== undefined) {
      if (typeof cfg[key] !== "string") {
        throw new VaultError(400, "invalid_schema", `${loc}.config.${key} must be a string`);
      }
      const trimmed = cfg[key].trim();
      if (trimmed.length > maxLen || CONTROL_CHAR_RE.test(trimmed)) {
        throw new VaultError(400, "invalid_schema", `${loc}.config.${key} is invalid`);
      }
      if (trimmed) out[key] = trimmed;
    }
  }

  if (cfg.providers !== undefined) {
    if (!Array.isArray(cfg.providers) || cfg.providers.length > PROVIDER_IDS.length) {
      throw new VaultError(400, "invalid_schema", `${loc}.config.providers is invalid`);
    }
    const providers: string[] = [];
    for (const p of cfg.providers) {
      if (typeof p !== "string" || !PROVIDER_IDS.includes(p as ProviderId)) {
        throw new VaultError(400, "invalid_schema", `${loc}.config.providers contains invalid ID`);
      }
      if (!providers.includes(p)) providers.push(p);
    }
    if (providers.length > 0) out.providers = providers.sort();
  }

  if (cfg.enabled !== undefined) {
    if (typeof cfg.enabled !== "boolean") {
      throw new VaultError(400, "invalid_schema", `${loc}.config.enabled must be a boolean`);
    }
    out.enabled = cfg.enabled;
  } else {
    out.enabled = true;
  }

  return { name, kind, config: out };
}

function validateWorkspaceEntry(raw: unknown, index: number): VaultWorkspaceEntry {
  const loc = `payload.workspaces[${index}]`;
  if (!isPlainObject(raw)) {
    throw new VaultError(400, "invalid_schema", `${loc} must be an object`);
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_WORKSPACE_KEYS.has(key)) {
      throw new VaultError(400, "invalid_schema", `${loc} contains unknown field "${key}"`);
    }
  }
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name || name.length > 100 || CONTROL_CHAR_RE.test(name)) {
    throw new VaultError(400, "invalid_schema", `${loc}.name is invalid`);
  }
  const hostName = typeof raw.hostName === "string" ? raw.hostName.trim() : "";
  if (!hostName || hostName.length > 80 || CONTROL_CHAR_RE.test(hostName)) {
    throw new VaultError(400, "invalid_schema", `${loc}.hostName is invalid`);
  }
  const cwd = typeof raw.cwd === "string" ? raw.cwd.trim() : "";
  if (!cwd || cwd.length > MAX_HOST_PATH_LEN || CONTROL_CHAR_RE.test(cwd)) {
    throw new VaultError(400, "invalid_schema", `${loc}.cwd is invalid`);
  }
  const kind = raw.kind === undefined ? "checkout" : raw.kind;
  if (kind !== "checkout" && kind !== "worktree") {
    throw new VaultError(400, "invalid_schema", `${loc}.kind must be checkout or worktree`);
  }
  let branch: string | null = null;
  if (raw.branch !== undefined && raw.branch !== null) {
    if (
      typeof raw.branch !== "string" ||
      raw.branch.trim().length > 200 ||
      CONTROL_CHAR_RE.test(raw.branch)
    ) {
      throw new VaultError(400, "invalid_schema", `${loc}.branch is invalid`);
    }
    branch = raw.branch.trim() || null;
  }
  let description: string | null = null;
  if (raw.description !== undefined && raw.description !== null) {
    if (
      typeof raw.description !== "string" ||
      raw.description.trim().length > 240 ||
      CONTROL_CHAR_RE.test(raw.description)
    ) {
      throw new VaultError(400, "invalid_schema", `${loc}.description is invalid`);
    }
    description = raw.description.trim() || null;
  }
  return { name, hostName, cwd, kind, branch, description };
}

export function parseAndVerifyVaultBundle(raw: unknown): VaultBundleV1 {
  assertVaultByteLimit(raw);
  if (!isPlainObject(raw)) {
    throw new VaultError(400, "invalid_schema", "Vault bundle must be a JSON object");
  }

  // Reject any sensitive keys/values before deeper processing.
  assertNoSensitiveData(raw);

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      throw new VaultError(400, "invalid_schema", `Vault bundle contains unknown field "${key}"`);
    }
  }
  if (raw.schemaVersion !== VAULT_SCHEMA_VERSION) {
    throw new VaultError(
      400,
      "invalid_schema",
      `Unsupported schemaVersion; expected "${VAULT_SCHEMA_VERSION}"`,
    );
  }
  if (typeof raw.exportedAt !== "string" || !raw.exportedAt.trim() || raw.exportedAt.length > 64) {
    throw new VaultError(400, "invalid_schema", "exportedAt must be a valid ISO timestamp string");
  }
  if (typeof raw.appVersion !== "string" || !raw.appVersion.trim() || raw.appVersion.length > 64) {
    throw new VaultError(400, "invalid_schema", "appVersion must be a non-empty string");
  }
  if (typeof raw.sha256 !== "string" || !SHA256_HEX_RE.test(raw.sha256)) {
    throw new VaultError(400, "integrity_mismatch", "sha256 must be a 64-character hex digest");
  }
  if (!isPlainObject(raw.payload)) {
    throw new VaultError(400, "invalid_schema", "payload must be a JSON object");
  }

  // Verify SHA-256 against the exact canonical payload BEFORE normalization.
  const rawPayload = raw.payload as unknown as VaultPayload;
  if (!verifyPayloadSha256(rawPayload, raw.sha256)) {
    throw new VaultError(
      400,
      "integrity_mismatch",
      "Vault bundle SHA-256 digest does not match payload",
    );
  }

  for (const key of Object.keys(raw.payload)) {
    if (!ALLOWED_PAYLOAD_KEYS.has(key)) {
      throw new VaultError(400, "invalid_schema", `payload contains unknown field "${key}"`);
    }
  }

  if (!Array.isArray(raw.payload.hosts) || raw.payload.hosts.length > VAULT_MAX_HOSTS) {
    throw new VaultError(
      400,
      "invalid_schema",
      `payload.hosts must be an array of at most ${VAULT_MAX_HOSTS} entries`,
    );
  }
  const hosts = raw.payload.hosts.map((entry, idx) => validateHostEntry(entry, idx));

  const usageCheck = validateUsageUserSettings(raw.payload.usageSettings);
  if (!usageCheck.ok) {
    throw new VaultError(400, "invalid_schema", `payload.usageSettings: ${usageCheck.error}`);
  }

  if (!Array.isArray(raw.payload.plugins) || raw.payload.plugins.length > VAULT_MAX_PLUGINS) {
    throw new VaultError(
      400,
      "invalid_schema",
      `payload.plugins must be an array of at most ${VAULT_MAX_PLUGINS} manifests`,
    );
  }
  const plugins: Record<string, unknown>[] = [];
  for (let i = 0; i < raw.payload.plugins.length; i += 1) {
    const entry = raw.payload.plugins[i];
    if (!isPlainObject(entry)) {
      throw new VaultError(400, "invalid_schema", `payload.plugins[${i}] must be a JSON object`);
    }
    plugins.push(entry);
  }

  if (
    !Array.isArray(raw.payload.workspaces) ||
    raw.payload.workspaces.length > VAULT_MAX_WORKSPACES
  ) {
    throw new VaultError(
      400,
      "invalid_schema",
      `payload.workspaces must be an array of at most ${VAULT_MAX_WORKSPACES} entries`,
    );
  }
  const workspaces = raw.payload.workspaces.map((entry, idx) => validateWorkspaceEntry(entry, idx));

  return {
    schemaVersion: VAULT_SCHEMA_VERSION,
    exportedAt: raw.exportedAt.trim(),
    appVersion: raw.appVersion.trim(),
    sha256: raw.sha256.toLowerCase(),
    payload: {
      hosts,
      usageSettings: usageCheck.settings,
      plugins,
      workspaces,
    },
  };
}

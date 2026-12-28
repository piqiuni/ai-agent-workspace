import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { env } from "../env.js";
import { parseJsonStripBom } from "../jsonBom.js";
import { atomicWritePrivateFile } from "./agyAccounts.js";
import type { ClaudeAccountsOptions } from "./claudeAccounts.js";
import type { CodexAccountsOptions } from "./codexAccounts.js";
import { readAgyRelayActiveWithMigration, writeAgyRelayActiveV2 } from "./relayCrypto.js";
import {
  DEFAULT_OWNER_SCOPE,
  listRelayStations,
  maskRelayApiKey,
  normalizeRelayAgyUrl,
  normalizeRelayClaudeUrl,
  normalizeRelayCodexUrl,
  recordAppliedRelayTargets,
  resolveRelayStationCredential,
  resolveRelayStationManagementCredential,
  type AgyRelayStatus,
  type RelayStationsOptions,
  type RelayStationSummary,
  type RelayTargetId,
} from "./relayStations.js";
import { ProviderAccountError } from "./types.js";

export const MAX_CLI_WRITEBACK_FILE_BYTES = 1024 * 1024;
export const MAX_CLI_WRITEBACK_BACKUPS = 5;
export const MISSING_FILE_DIGEST = "missing";

const VALID_BACKUP_ID_RE = /^[a-z0-9][a-z0-9._-]{0,96}$/i;
const VALID_TARGETS = new Set<RelayTargetId>(["codex", "claude-code", "agy"]);
const SOVREL_RELAY_PREFIX = "sovrel_relay_";
const SK_LITERAL_RE = /sk-[A-Za-z0-9_-]{8,}/g;
const SECRET_JSON_KEY_RE = /^(openai_api_key|anthropic_auth_token|anthropic_api_key|gemini_api_key|apikey|apikeyenc|access_token|refresh_token|id_token|token|secret)$/i;
const SECRET_TOML_LINE_RE = /^(\s*(?:api_key|token|secret|auth_token|password)\s*=\s*)(.+)$/i;

export type CliWritebackFileKey = "codex-auth" | "codex-config" | "claude-settings" | "agy-active";

export interface CliWritebackOptions extends RelayStationsOptions {
  codexOptions?: CodexAccountsOptions;
  claudeOptions?: ClaudeAccountsOptions;
  /** Internal test seam to simulate a mid-apply write failure and assert auto-rollback. */
  afterWriteHook?: (fileKey: CliWritebackFileKey) => void;
}

export interface CliWritebackDiffFile {
  fileKey: CliWritebackFileKey;
  target: RelayTargetId;
  label: string;
  existed: boolean;
  changed: boolean;
  sha256Before: string;
  diffLines: string[];
  truncated: boolean;
}

export interface CliWritebackPreviewResult {
  stationId: string;
  stationName: string;
  targets: RelayTargetId[];
  warnings: string[];
  expectedDigests: Record<string, string>;
  files: CliWritebackDiffFile[];
}

export interface CliWritebackBackupFileMeta {
  fileKey: CliWritebackFileKey;
  label: string;
  existed: boolean;
  sizeBytes: number;
}

export interface CliWritebackBackupMeta {
  backupId: string;
  stationId: string;
  stationName: string;
  targets: RelayTargetId[];
  createdAt: number;
  files: CliWritebackBackupFileMeta[];
}

interface BackupManifest {
  version: 1;
  backupId: string;
  ownerScope: string;
  stationId: string;
  stationName: string;
  targets: RelayTargetId[];
  createdAt: number;
  files: Array<CliWritebackBackupFileMeta & { sha256Before: string; sha256After: string }>;
}

interface PlannedTargetFile {
  fileKey: CliWritebackFileKey;
  target: RelayTargetId;
  label: string;
  rootDir: string;
  filePath: string;
  format: "json" | "toml";
  existed: boolean;
  beforeBytes: Buffer | null;
  sha256Before: string;
  afterContent: string;
  beforePreviewText: string;
  afterPreviewText: string;
}

const resolveOwnerScope = (opts: CliWritebackOptions): string => opts.ownerUserId?.trim() || DEFAULT_OWNER_SCOPE;
const ownerHash = (scope: string): string => crypto.createHash("sha256").update(scope).digest("hex").slice(0, 32);
const sha256Hex = (data: Buffer | string): string => crypto.createHash("sha256").update(data).digest("hex");

function atomicWritePrivateBytes(filePath: string, bytes: Buffer, mode = 0o600): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomUUID()}`);
  try {
    fs.writeFileSync(tmpPath, bytes, { mode });
    fs.renameSync(tmpPath, filePath);
    try { fs.chmodSync(filePath, mode); } catch { /* Windows best-effort */ }
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

function resolveRoots(opts: CliWritebackOptions) {
  const dataDir = opts.dataDir ?? env.dataDir;
  const codexHome = opts.codexOptions?.codexHome ?? process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
  const claudeHome = opts.claudeOptions?.claudeHome ?? process.env.CLAUDE_CONFIG_DIR?.trim() ?? path.join(os.homedir(), ".claude");
  const agyRelayDir = path.join(dataDir, "provider-accounts", "agy-relay");
  const backupsRoot = path.join(dataDir, "provider-accounts", "cli-writeback-backups", ownerHash(resolveOwnerScope(opts)));
  return { dataDir, codexHome, claudeHome, agyRelayDir, backupsRoot };
}

function resolveFileLocation(fileKey: CliWritebackFileKey, roots: ReturnType<typeof resolveRoots>): { rootDir: string; filePath: string; label: string; target: RelayTargetId } {
  switch (fileKey) {
    case "codex-auth":
      return { rootDir: roots.codexHome, filePath: path.join(roots.codexHome, "auth.json"), label: "~/.codex/auth.json", target: "codex" };
    case "codex-config":
      return { rootDir: roots.codexHome, filePath: path.join(roots.codexHome, "config.toml"), label: "~/.codex/config.toml", target: "codex" };
    case "claude-settings":
      return { rootDir: roots.claudeHome, filePath: path.join(roots.claudeHome, "settings.json"), label: "~/.claude/settings.json", target: "claude-code" };
    case "agy-active":
      return { rootDir: roots.agyRelayDir, filePath: path.join(roots.agyRelayDir, "active.json"), label: "agy-relay/active.json", target: "agy" };
  }
}

function normalizeTargets(raw: unknown): RelayTargetId[] {
  if (!Array.isArray(raw)) return [];
  const out = new Set<RelayTargetId>();
  for (const item of raw) {
    if (typeof item === "string" && VALID_TARGETS.has(item as RelayTargetId)) out.add(item as RelayTargetId);
  }
  return [...out];
}

function isInsideRoot(realRoot: string, realCandidate: string): boolean {
  const rel = path.relative(realRoot, realCandidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function assertNotSymlinkIfExists(targetPath: string, errorMessage: string): fs.Stats | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new ProviderAccountError(400, "unsafe_target_path", errorMessage);
  }
  if (stat.isSymbolicLink()) {
    throw new ProviderAccountError(400, "unsafe_target_path", errorMessage);
  }
  return stat;
}

function assertSafeTargetFile(rootDir: string, filePath: string, maxBytes = MAX_CLI_WRITEBACK_FILE_BYTES): { existed: boolean; bytes: Buffer | null } {
  const rootStat = assertNotSymlinkIfExists(rootDir, "Target configuration directory must not be a symlink");
  if (rootStat && !rootStat.isDirectory()) {
    throw new ProviderAccountError(400, "unsafe_target_path", "Target configuration directory is invalid");
  }
  const parentDir = path.dirname(filePath);
  if (parentDir !== rootDir) {
    const parentStat = assertNotSymlinkIfExists(parentDir, "Target configuration parent directory must not be a symlink");
    if (parentStat && !parentStat.isDirectory()) {
      throw new ProviderAccountError(400, "unsafe_target_path", "Target configuration parent path is invalid");
    }
    if (rootStat && parentStat && !isInsideRoot(fs.realpathSync(rootDir), fs.realpathSync(parentDir))) {
      throw new ProviderAccountError(400, "unsafe_target_path", "Target path escapes configuration directory");
    }
  }
  const fileStat = assertNotSymlinkIfExists(filePath, "Target configuration file must not be a symlink");
  if (!fileStat) return { existed: false, bytes: null };
  if (!fileStat.isFile()) {
    throw new ProviderAccountError(400, "unsafe_target_path", "Target configuration path must be a regular file");
  }
  if (rootStat && !isInsideRoot(fs.realpathSync(rootDir), fs.realpathSync(filePath))) {
    throw new ProviderAccountError(400, "unsafe_target_path", "Target file escapes configuration directory");
  }
  if (fileStat.size > maxBytes) {
    throw new ProviderAccountError(413, "config_too_large", "Target configuration file exceeds 1 MiB limit");
  }
  return { existed: true, bytes: fs.readFileSync(filePath) };
}

function escapeTomlStr(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r/g, "\\r").replace(/\n/g, "\\n").replace(/\t/g, "\\t")}"`;
}

function renderCodexConfigForRelay(tomlText: string, providerKey: string, label: string, baseUrl: string, wireApi: string, defaultModel: string | null): string {
  const eol = tomlText.includes("\r\n") ? "\r\n" : "\n";
  const lines = tomlText.length === 0 ? [] : tomlText.split(/\r?\n/);
  const firstTableIdx = lines.findIndex((ln) => /^\s*\[/.test(ln));
  const topLines = (firstTableIdx >= 0 ? lines.slice(0, firstTableIdx) : lines).filter(
    (ln) => !/^\s*model_provider\s*=/.test(ln) && !(defaultModel && /^\s*model\s*=/.test(ln)),
  );
  const restLines = firstTableIdx >= 0 ? lines.slice(firstTableIdx) : [];
  const headerLines = [`model_provider = ${escapeTomlStr(providerKey)}`];
  if (defaultModel) headerLines.push(`model = ${escapeTomlStr(defaultModel)}`);
  const keptRest: string[] = [];
  let skipping = false;
  const targetHeaderRe = new RegExp(`^\\s*\\[\\s*model_providers\\.(?:"${providerKey}"|'${providerKey}'|${providerKey})\\s*\\]`);
  for (const ln of restLines) {
    if (/^\s*\[/.test(ln)) skipping = targetHeaderRe.test(ln);
    if (!skipping) keptRest.push(ln);
  }
  while (keptRest.length > 0 && keptRest[keptRest.length - 1] === "") keptRest.pop();
  while (topLines.length > 0 && topLines[topLines.length - 1] === "") topLines.pop();
  const block = [
    `[model_providers.${providerKey}]`,
    `name = ${escapeTomlStr(label)}`,
    `base_url = ${escapeTomlStr(baseUrl)}`,
    `env_key = "OPENAI_API_KEY"`,
    `wire_api = ${escapeTomlStr(wireApi)}`,
    "requires_openai_auth = false",
  ];
  return `${[...headerLines, ...topLines, "", ...keptRest, ...(keptRest.length ? [""] : []), ...block].join(eol)}${eol}`;
}

function scrubSecrets(text: string, secrets: readonly (string | null | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.trim().length >= 4) out = out.replaceAll(secret.trim(), "<redacted>");
  }
  return out.replace(SK_LITERAL_RE, "<redacted>");
}

function redactJsonValue(value: unknown, secrets: readonly (string | null | undefined)[]): unknown {
  if (typeof value === "string") return scrubSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactJsonValue(item, secrets));
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === "tokens" && v && typeof v === "object" && !Array.isArray(v)) {
      const tokOut: Record<string, unknown> = {};
      for (const tk of Object.keys(v as Record<string, unknown>)) tokOut[tk] = "<redacted>";
      out[k] = tokOut;
    } else if (SECRET_JSON_KEY_RE.test(k)) {
      out[k] = typeof v === "string" && v.trim() ? maskRelayApiKey(v) : "<redacted>";
    } else {
      out[k] = redactJsonValue(v, secrets);
    }
  }
  return out;
}

function redactText(text: string, format: "json" | "toml", secrets: readonly (string | null | undefined)[]): string {
  if (!text) return "";
  if (format === "json") {
    try {
      return JSON.stringify(redactJsonValue(parseJsonStripBom(text), secrets), null, 2);
    } catch {
      return scrubSecrets(text, secrets);
    }
  }
  return scrubSecrets(
    text
      .split(/\r?\n/)
      .map((line) => (SECRET_TOML_LINE_RE.test(line) ? line.replace(SECRET_TOML_LINE_RE, '$1"<redacted>"') : line))
      .join("\n"),
    secrets,
  );
}

function buildUnifiedDiffLines(beforeText: string, afterText: string, secrets: readonly (string | null | undefined)[]): { lines: string[]; truncated: boolean } {
  const before = beforeText ? beforeText.split(/\r?\n/) : [];
  const after = afterText ? afterText.split(/\r?\n/) : [];
  if (beforeText === afterText) return { lines: [" (no changes)"], truncated: false };
  const maxLines = 180;
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    if (out.length >= maxLines) return { lines: out, truncated: true };
    const b = before[i];
    const a = after[j];
    if (b === a) {
      out.push(` ${scrubSecrets(b ?? "", secrets)}`);
      i += 1;
      j += 1;
    } else if (b !== undefined && !after.slice(j, j + 5).includes(b)) {
      out.push(`-${scrubSecrets(b, secrets)}`);
      i += 1;
    } else if (a !== undefined) {
      out.push(`+${scrubSecrets(a, secrets)}`);
      j += 1;
    } else {
      out.push(`-${scrubSecrets(b ?? "", secrets)}`);
      i += 1;
    }
  }
  return { lines: out, truncated: false };
}

function hasCodexOAuthTokens(bytes: Buffer | null): boolean {
  if (!bytes) return false;
  try {
    const parsed = parseJsonStripBom(bytes.toString("utf8")) as Record<string, unknown>;
    const tokens = parsed?.tokens;
    if (!tokens || typeof tokens !== "object" || Array.isArray(tokens)) return false;
    const obj = tokens as Record<string, unknown>;
    return Boolean(obj.id_token || obj.access_token || obj.refresh_token || Object.keys(obj).length > 0);
  } catch {
    return false;
  }
}

function planWriteback(
  stationId: string,
  targetsInput: RelayTargetId[],
  opts: CliWritebackOptions,
): {
  station: RelayStationSummary;
  apiKey: string;
  secrets: Array<string | null>;
  targets: RelayTargetId[];
  warnings: string[];
  plans: PlannedTargetFile[];
  roots: ReturnType<typeof resolveRoots>;
} {
  const targets = normalizeTargets(targetsInput);
  if (targets.length === 0) throw new ProviderAccountError(400, "invalid_targets", "Select at least one target CLI");
  const { station, apiKey } = resolveRelayStationCredential(stationId, opts);
  const secrets: Array<string | null> = [apiKey];
  if (station.managementConfigured) {
    try { secrets.push(resolveRelayStationManagementCredential(stationId, opts).managementToken); } catch { /* skip */ }
  }
  const roots = resolveRoots(opts);
  const warnings: string[] = [];
  const plans: PlannedTargetFile[] = [];

  if (targets.includes("codex")) {
    const authLoc = resolveFileLocation("codex-auth", roots);
    const authState = assertSafeTargetFile(authLoc.rootDir, authLoc.filePath);
    if (hasCodexOAuthTokens(authState.bytes)) warnings.push("codex_oauth_will_be_replaced");
    const beforeAuthText = authState.bytes ? authState.bytes.toString("utf8") : "";
    const afterAuthText = JSON.stringify({ OPENAI_API_KEY: apiKey }, null, 2);
    plans.push({
      fileKey: "codex-auth",
      target: "codex",
      label: authLoc.label,
      rootDir: authLoc.rootDir,
      filePath: authLoc.filePath,
      format: "json",
      existed: authState.existed,
      beforeBytes: authState.bytes,
      sha256Before: authState.bytes ? sha256Hex(authState.bytes) : MISSING_FILE_DIGEST,
      afterContent: afterAuthText,
      beforePreviewText: redactText(beforeAuthText, "json", secrets),
      afterPreviewText: redactText(afterAuthText, "json", secrets),
    });

    const cfgLoc = resolveFileLocation("codex-config", roots);
    const cfgState = assertSafeTargetFile(cfgLoc.rootDir, cfgLoc.filePath);
    const beforeCfgText = cfgState.bytes ? cfgState.bytes.toString("utf8") : "";
    const codexUrl = normalizeRelayCodexUrl(station.baseUrl);
    const slug = new URL(codexUrl).host.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 24) || "custom";
    const hashSuffix = sha256Hex(`${codexUrl}:${station.wireApi}`).slice(0, 6);
    const providerKey = `${SOVREL_RELAY_PREFIX}${slug}_${hashSuffix}`;
    const afterCfgText = renderCodexConfigForRelay(beforeCfgText, providerKey, station.name, codexUrl, station.wireApi, station.defaultModel);
    plans.push({
      fileKey: "codex-config",
      target: "codex",
      label: cfgLoc.label,
      rootDir: cfgLoc.rootDir,
      filePath: cfgLoc.filePath,
      format: "toml",
      existed: cfgState.existed,
      beforeBytes: cfgState.bytes,
      sha256Before: cfgState.bytes ? sha256Hex(cfgState.bytes) : MISSING_FILE_DIGEST,
      afterContent: afterCfgText,
      beforePreviewText: redactText(beforeCfgText, "toml", secrets),
      afterPreviewText: redactText(afterCfgText, "toml", secrets),
    });
  }

  if (targets.includes("claude-code")) {
    const loc = resolveFileLocation("claude-settings", roots);
    const state = assertSafeTargetFile(loc.rootDir, loc.filePath);
    const beforeText = state.bytes ? state.bytes.toString("utf8") : "";
    let parsedRaw: Record<string, unknown> = {};
    if (beforeText.trim()) {
      try {
        const parsed = parseJsonStripBom(beforeText);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not object");
        parsedRaw = { ...(parsed as Record<string, unknown>) };
      } catch {
        throw new ProviderAccountError(400, "invalid_existing_config", "Existing Claude settings.json is not valid JSON");
      }
    }
    const existingEnv = parsedRaw.env && typeof parsedRaw.env === "object" && !Array.isArray(parsedRaw.env)
      ? { ...(parsedRaw.env as Record<string, unknown>) }
      : {};
    delete existingEnv.ANTHROPIC_AUTH_TOKEN;
    delete existingEnv.ANTHROPIC_API_KEY;
    delete existingEnv.ANTHROPIC_MODEL;
    existingEnv.ANTHROPIC_BASE_URL = normalizeRelayClaudeUrl(station.baseUrl);
    existingEnv[station.claudeAuthField] = apiKey;
    if (station.defaultModel) existingEnv.ANTHROPIC_MODEL = station.defaultModel;
    const afterText = JSON.stringify({ ...parsedRaw, env: existingEnv }, null, 2);
    plans.push({
      fileKey: "claude-settings",
      target: "claude-code",
      label: loc.label,
      rootDir: loc.rootDir,
      filePath: loc.filePath,
      format: "json",
      existed: state.existed,
      beforeBytes: state.bytes,
      sha256Before: state.bytes ? sha256Hex(state.bytes) : MISSING_FILE_DIGEST,
      afterContent: afterText,
      beforePreviewText: redactText(beforeText, "json", secrets),
      afterPreviewText: redactText(afterText, "json", secrets),
    });
  }

  if (targets.includes("agy")) {
    const loc = resolveFileLocation("agy-active", roots);
    const state = assertSafeTargetFile(loc.rootDir, loc.filePath);
    const prevAgy = state.existed ? readAgyRelayActiveWithMigration(loc.filePath, { masterSecret: opts.masterSecret }) : null;
    const beforePreview = prevAgy
      ? JSON.stringify({ enabled: prevAgy.enabled, stationId: prevAgy.stationId, label: prevAgy.label, baseUrl: prevAgy.baseUrl, defaultModel: prevAgy.defaultModel, maskedApiKey: prevAgy.apiKey ? maskRelayApiKey(prevAgy.apiKey) : null }, null, 2)
      : "";
    const afterPreview = JSON.stringify({ enabled: true, stationId: station.id, label: station.name, baseUrl: normalizeRelayAgyUrl(station.baseUrl), defaultModel: station.defaultModel, maskedApiKey: maskRelayApiKey(apiKey) }, null, 2);
    plans.push({
      fileKey: "agy-active",
      target: "agy",
      label: loc.label,
      rootDir: loc.rootDir,
      filePath: loc.filePath,
      format: "json",
      existed: state.existed,
      beforeBytes: state.bytes,
      sha256Before: state.bytes ? sha256Hex(state.bytes) : MISSING_FILE_DIGEST,
      afterContent: "",
      beforePreviewText: beforePreview,
      afterPreviewText: afterPreview,
    });
  }

  return { station, apiKey, secrets, targets, warnings, plans, roots };
}

export function previewCliWriteback(stationId: string, targetsInput: RelayTargetId[], opts: CliWritebackOptions = {}): CliWritebackPreviewResult {
  const planned = planWriteback(stationId, targetsInput, opts);
  const expectedDigests: Record<string, string> = {};
  const files: CliWritebackDiffFile[] = planned.plans.map((p) => {
    expectedDigests[p.fileKey] = p.sha256Before;
    const diff = buildUnifiedDiffLines(p.beforePreviewText, p.afterPreviewText, planned.secrets);
    return {
      fileKey: p.fileKey,
      target: p.target,
      label: p.label,
      existed: p.existed,
      changed: p.beforePreviewText !== p.afterPreviewText,
      sha256Before: p.sha256Before,
      diffLines: diff.lines,
      truncated: diff.truncated,
    };
  });
  return { stationId: planned.station.id, stationName: planned.station.name, targets: planned.targets, warnings: planned.warnings, expectedDigests, files };
}

function assertValidBackupId(raw: unknown): string {
  const id = typeof raw === "string" ? raw.trim() : "";
  if (!id || !VALID_BACKUP_ID_RE.test(id) || id.includes("..")) {
    throw new ProviderAccountError(400, "invalid_backup_id", "Invalid backup ID");
  }
  return id;
}

function toBackupMeta(manifest: BackupManifest): CliWritebackBackupMeta {
  return {
    backupId: manifest.backupId,
    stationId: manifest.stationId,
    stationName: manifest.stationName,
    targets: manifest.targets,
    createdAt: manifest.createdAt,
    files: manifest.files.map((f) => ({ fileKey: f.fileKey, label: f.label, existed: f.existed, sizeBytes: f.sizeBytes })),
  };
}

function pruneOldBackups(backupsRoot: string): void {
  const rootStat = assertNotSymlinkIfExists(backupsRoot, "Backup directory must not be a symlink");
  if (!rootStat || !rootStat.isDirectory()) return;
  const entries = fs.readdirSync(backupsRoot).filter((name) => VALID_BACKUP_ID_RE.test(name) && !name.includes(".."));
  const manifests: Array<{ dir: string; createdAt: number; id: string }> = [];
  for (const name of entries) {
    const dir = path.join(backupsRoot, name);
    const stat = assertNotSymlinkIfExists(dir, "Backup bundle must not be a symlink");
    if (!stat || !stat.isDirectory()) continue;
    const manifestPath = path.join(dir, "manifest.json");
    let createdAt = stat.mtimeMs;
    try {
      const mStat = fs.lstatSync(manifestPath);
      if (!mStat.isSymbolicLink() && mStat.isFile()) {
        const parsed = parseJsonStripBom(fs.readFileSync(manifestPath, "utf8")) as Partial<BackupManifest>;
        if (typeof parsed.createdAt === "number") createdAt = parsed.createdAt;
      }
    } catch { /* fallback to mtime */ }
    manifests.push({ dir, createdAt, id: name });
  }
  manifests.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
  for (const stale of manifests.slice(MAX_CLI_WRITEBACK_BACKUPS)) {
    fs.rmSync(stale.dir, { recursive: true, force: true });
  }
}

function restoreBackupEntries(
  backupDir: string,
  manifest: BackupManifest,
  roots: ReturnType<typeof resolveRoots>,
): CliWritebackFileKey[] {
  const loaded: Array<{ file: BackupManifest["files"][number]; loc: ReturnType<typeof resolveFileLocation>; bytes: Buffer | null }> = [];
  for (const entry of manifest.files) {
    if (!["codex-auth", "codex-config", "claude-settings", "agy-active"].includes(entry.fileKey)) {
      throw new ProviderAccountError(500, "backup_corrupt", "Backup manifest contains invalid file key");
    }
    const loc = resolveFileLocation(entry.fileKey, roots);
    assertSafeTargetFile(loc.rootDir, loc.filePath);
    if (entry.existed) {
      const bakPath = path.join(backupDir, `${entry.fileKey}.bak`);
      const bakState = assertSafeTargetFile(backupDir, bakPath);
      if (!bakState.existed || !bakState.bytes || sha256Hex(bakState.bytes) !== entry.sha256Before) {
        throw new ProviderAccountError(500, "backup_corrupt", "Backup file integrity check failed");
      }
      loaded.push({ file: entry, loc, bytes: bakState.bytes });
    } else {
      loaded.push({ file: entry, loc, bytes: null });
    }
  }
  const restored: CliWritebackFileKey[] = [];
  for (const item of loaded) {
    if (item.file.existed && item.bytes) {
      fs.mkdirSync(item.loc.rootDir, { recursive: true, mode: 0o700 });
      atomicWritePrivateBytes(item.loc.filePath, item.bytes, 0o600);
      const reread = fs.readFileSync(item.loc.filePath);
      if (sha256Hex(reread) !== item.file.sha256Before) {
        throw new ProviderAccountError(500, "rollback_verify_failed", "Restored file verification failed");
      }
    } else {
      const existing = assertNotSymlinkIfExists(item.loc.filePath, "Target path must not be a symlink");
      if (existing) fs.unlinkSync(item.loc.filePath);
      if (fs.existsSync(item.loc.filePath)) {
        throw new ProviderAccountError(500, "rollback_verify_failed", "Failed to remove newly created file");
      }
    }
    restored.push(item.file.fileKey);
  }
  return restored;
}

export function applyCliWriteback(
  stationId: string,
  input: { targets: RelayTargetId[]; expectedDigests?: Record<string, string>; confirmed?: boolean },
  opts: CliWritebackOptions = {},
): {
  ok: true;
  backup: CliWritebackBackupMeta;
  appliedTargets: RelayTargetId[];
  warnings: string[];
  stations: RelayStationSummary[];
  agyRelay: AgyRelayStatus;
} {
  if (input.confirmed !== true) {
    throw new ProviderAccountError(400, "cli_writeback_confirmation_required", "Explicit confirmation is required before writing local CLI files");
  }
  const now = opts.now ?? Date.now();
  const planned = planWriteback(stationId, input.targets, opts);
  const expected = input.expectedDigests && typeof input.expectedDigests === "object" ? input.expectedDigests : null;
  for (const p of planned.plans) {
    if (!expected || expected[p.fileKey] !== p.sha256Before) {
      throw new ProviderAccountError(409, "cli_writeback_revision_conflict", "Local CLI config changed since preview; refresh the diff preview before applying");
    }
  }

  assertNotSymlinkIfExists(planned.roots.backupsRoot, "Backup directory must not be a symlink");
  fs.mkdirSync(planned.roots.backupsRoot, { recursive: true, mode: 0o700 });
  const backupId = `wb-${now}-${crypto.randomBytes(4).toString("hex")}`;
  const backupDir = path.join(planned.roots.backupsRoot, backupId);
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });

  const manifestFiles: BackupManifest["files"] = [];
  for (const p of planned.plans) {
    if (p.existed && p.beforeBytes) {
      atomicWritePrivateBytes(path.join(backupDir, `${p.fileKey}.bak`), p.beforeBytes, 0o600);
    }
    manifestFiles.push({
      fileKey: p.fileKey,
      label: p.label,
      existed: p.existed,
      sizeBytes: p.beforeBytes ? p.beforeBytes.byteLength : 0,
      sha256Before: p.sha256Before,
      sha256After: "",
    });
  }
  const manifest: BackupManifest = {
    version: 1,
    backupId,
    ownerScope: resolveOwnerScope(opts),
    stationId: planned.station.id,
    stationName: planned.station.name,
    targets: planned.targets,
    createdAt: now,
    files: manifestFiles,
  };
  atomicWritePrivateFile(path.join(backupDir, "manifest.json"), JSON.stringify(manifest, null, 2), 0o600);

  try {
    for (const p of planned.plans) {
      assertSafeTargetFile(p.rootDir, p.filePath);
      fs.mkdirSync(p.rootDir, { recursive: true, mode: 0o700 });
      if (p.fileKey === "agy-active") {
        const prev = p.existed ? readAgyRelayActiveWithMigration(p.filePath, { masterSecret: opts.masterSecret }) : null;
        writeAgyRelayActiveV2(
          p.filePath,
          { enabled: true, stationId: planned.station.id, label: planned.station.name, baseUrl: normalizeRelayAgyUrl(planned.station.baseUrl), apiKey: planned.apiKey, defaultModel: planned.station.defaultModel, updatedAt: now, revision: (prev?.revision ?? 0) + 1 },
          { masterSecret: opts.masterSecret },
        );
        const verified = readAgyRelayActiveWithMigration(p.filePath, { masterSecret: opts.masterSecret });
        if (!verified || !verified.enabled || verified.apiKey !== planned.apiKey || verified.stationId !== planned.station.id) {
          throw new Error("agy-active verification failed");
        }
        const entry = manifest.files.find((f) => f.fileKey === p.fileKey);
        if (entry) entry.sha256After = sha256Hex(fs.readFileSync(p.filePath));
      } else {
        atomicWritePrivateFile(p.filePath, p.afterContent, 0o600);
        const expectedHash = sha256Hex(Buffer.from(p.afterContent, "utf8"));
        const actualHash = sha256Hex(fs.readFileSync(p.filePath));
        if (actualHash !== expectedHash) throw new Error(`${p.fileKey} verification failed`);
        const entry = manifest.files.find((f) => f.fileKey === p.fileKey);
        if (entry) entry.sha256After = actualHash;
      }
      opts.afterWriteHook?.(p.fileKey);
    }
    atomicWritePrivateFile(path.join(backupDir, "manifest.json"), JSON.stringify(manifest, null, 2), 0o600);
  } catch (cause) {
    try { restoreBackupEntries(backupDir, manifest, planned.roots); } catch { /* surface failure */ }
    const detail = scrubSecrets(cause instanceof Error ? cause.message : "write failed", planned.secrets).slice(0, 120);
    throw new ProviderAccountError(500, "cli_writeback_failed_rolled_back", `CLI writeback failed and was rolled back: ${detail}`);
  }

  pruneOldBackups(planned.roots.backupsRoot);
  recordAppliedRelayTargets(planned.station.id, planned.targets, opts);
  return { ok: true, backup: toBackupMeta(manifest), appliedTargets: planned.targets, warnings: planned.warnings, ...listRelayStations(opts) };
}

export function listCliWritebackBackups(opts: CliWritebackOptions = {}): { backups: CliWritebackBackupMeta[] } {
  const roots = resolveRoots(opts);
  const rootStat = assertNotSymlinkIfExists(roots.backupsRoot, "Backup directory must not be a symlink");
  if (!rootStat || !rootStat.isDirectory()) return { backups: [] };
  const owner = resolveOwnerScope(opts);
  const out: CliWritebackBackupMeta[] = [];
  for (const name of fs.readdirSync(roots.backupsRoot)) {
    if (!VALID_BACKUP_ID_RE.test(name) || name.includes("..")) continue;
    const bundleDir = path.join(roots.backupsRoot, name);
    try {
      const bStat = fs.lstatSync(bundleDir);
      if (bStat.isSymbolicLink() || !bStat.isDirectory()) continue;
      const manifestPath = path.join(bundleDir, "manifest.json");
      const mStat = fs.lstatSync(manifestPath);
      if (mStat.isSymbolicLink() || !mStat.isFile() || mStat.size > MAX_CLI_WRITEBACK_FILE_BYTES) continue;
      const manifest = parseJsonStripBom(fs.readFileSync(manifestPath, "utf8")) as BackupManifest;
      if (manifest.version !== 1 || manifest.ownerScope !== owner || !Array.isArray(manifest.files)) continue;
      out.push(toBackupMeta(manifest));
    } catch { /* skip unreadable backup */ }
  }
  out.sort((a, b) => b.createdAt - a.createdAt || b.backupId.localeCompare(a.backupId));
  return { backups: out };
}

export function rollbackCliWriteback(
  input: { backupId: string; confirmed?: boolean },
  opts: CliWritebackOptions = {},
): { ok: true; backupId: string; restoredFiles: CliWritebackFileKey[]; stations: RelayStationSummary[]; agyRelay: AgyRelayStatus } {
  if (input.confirmed !== true) {
    throw new ProviderAccountError(400, "cli_writeback_confirmation_required", "Explicit confirmation is required before rolling back local CLI files");
  }
  const backupId = assertValidBackupId(input.backupId);
  const roots = resolveRoots(opts);
  const rootStat = assertNotSymlinkIfExists(roots.backupsRoot, "Backup directory must not be a symlink");
  if (!rootStat || !rootStat.isDirectory()) {
    throw new ProviderAccountError(404, "backup_not_found", `Backup "${backupId}" was not found`);
  }
  const backupDir = path.join(roots.backupsRoot, backupId);
  const bundleStat = assertNotSymlinkIfExists(backupDir, "Backup bundle must not be a symlink");
  if (!bundleStat || !bundleStat.isDirectory() || !isInsideRoot(fs.realpathSync(roots.backupsRoot), fs.realpathSync(backupDir))) {
    throw new ProviderAccountError(404, "backup_not_found", `Backup "${backupId}" was not found`);
  }
  const manifestPath = path.join(backupDir, "manifest.json");
  const manifestState = assertSafeTargetFile(backupDir, manifestPath);
  if (!manifestState.existed || !manifestState.bytes) {
    throw new ProviderAccountError(404, "backup_not_found", `Backup "${backupId}" manifest was not found`);
  }
  let manifest: BackupManifest;
  try {
    manifest = parseJsonStripBom(manifestState.bytes.toString("utf8")) as BackupManifest;
  } catch {
    throw new ProviderAccountError(500, "backup_corrupt", "Backup manifest is not valid JSON");
  }
  if (manifest.version !== 1 || manifest.ownerScope !== resolveOwnerScope(opts) || !Array.isArray(manifest.files)) {
    throw new ProviderAccountError(404, "backup_not_found", `Backup "${backupId}" was not found`);
  }
  const restoredFiles = restoreBackupEntries(backupDir, manifest, roots);
  return { ok: true, backupId, restoredFiles, ...listRelayStations(opts) };
}

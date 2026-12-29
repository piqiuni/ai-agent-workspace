import fs from "node:fs";
import path from "node:path";
import type { HostRow } from "./db.js";
import { env } from "./env.js";
import {
  resolveLocalStoragePaths,
  type StorageScanOverrides,
} from "./deviceStoragePaths.js";

export type StoragePolicyAgent = "codex" | "claude" | "agy";
export type StoragePolicyAction = "archive" | "delete-archived" | "delete-brain-artifacts";

export interface StorageRetentionPolicy {
  agent: StoragePolicyAgent;
  retainDays: number;
  maxHistory: number;
  action: StoragePolicyAction;
}

export interface StoragePolicyFilePreview {
  relativePath: string;
  bytes: number;
  modifiedAt: number;
  sessionId: string | null;
}

export interface StoragePolicyPreview {
  hostId: string;
  agent: StoragePolicyAgent;
  supported: boolean;
  reason: string | null;
  action: StoragePolicyAction;
  retainDays: number;
  maxHistory: number;
  scannedAt: number;
  root: string | null;
  totalFiles: number;
  totalBytes: number;
  keepFiles: number;
  keepBytes: number;
  archiveFiles: number;
  archiveBytes: number;
  excludedActive: number;
  excludedRecent: number;
  files: StoragePolicyFilePreview[];
  warnings: string[];
}

export interface StoragePolicyExecuteResult {
  hostId: string;
  agent: StoragePolicyAgent;
  action: StoragePolicyAction;
  archivedFiles: number;
  archivedBytes: number;
  deletedFiles: number;
  deletedBytes: number;
  skippedActive: number;
  skippedProtected: number;
  archiveDir: string | null;
  warnings: string[];
}

export class StoragePolicyError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "StoragePolicyError";
  }
}

const MAX_SCAN_FILES = 20_000;
const MAX_PREVIEW_FILES = 200;
const RECENT_GUARD_MS = 15 * 60_000;
const MAX_RETAIN_DAYS = 3_650;
const MAX_HISTORY = 100_000;

const NON_CRITICAL_BRAIN_EXT_RE = /\.(png|jpe?g|webp|gif|svg|bmp|tmp|log|cache|bak)$/i;

/** Strictly protect credential files, private keys, tokens, and SQLite databases. */
export function isStrictlyProtectedStorageFile(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  if (
    base === "auth.json" ||
    base === "credentials.json" ||
    base === ".credentials.json" ||
    base === ".env" ||
    base.startsWith(".env.") ||
    base === "config.json" ||
    base === "config.toml" ||
    base === "settings.json" ||
    base === "id_rsa" ||
    base === "id_ed25519" ||
    base === "known_hosts"
  ) {
    return true;
  }
  if (/\.(db|sqlite|sqlite3)(-wal|-shm|-journal)?$/i.test(base)) return true;
  if (/\.(pem|key|p12|pfx|crt|cer|keystore)$/i.test(base)) return true;
  if (/(^|[._-])(secret|token|credential|auth|apikey|api_key)([._-]|$)/i.test(base)) return true;
  return false;
}

function isNonCriticalBrainArtifact(relativePath: string): boolean {
  const norm = relativePath.replace(/\\/g, "/").toLowerCase();
  if (norm.includes("/.system_generated/") || norm.startsWith(".system_generated/")) return false;
  if (norm.includes("/logs/") && norm.endsWith(".jsonl")) return false;
  if (/transcript/i.test(norm)) return false;
  if (isStrictlyProtectedStorageFile(norm)) return false;
  if (norm.endsWith(".md") || norm.endsWith(".markdown")) return false;
  if (norm.includes("/scratch/") || norm.startsWith("scratch/")) return true;
  return NON_CRITICAL_BRAIN_EXT_RE.test(norm);
}

interface PolicyFile {
  absolutePath: string;
  relativePath: string;
  sessionId: string | null;
  bytes: number;
  modifiedAt: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function boundedInteger(
  raw: unknown,
  label: string,
  min: number,
  max: number,
): number {
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new StoragePolicyError(
      400,
      "invalid_policy",
      `${label} must be an integer between ${min} and ${max}`,
    );
  }
  return value;
}

export function parseStorageRetentionPolicy(raw: unknown): StorageRetentionPolicy {
  if (!isPlainRecord(raw)) {
    throw new StoragePolicyError(400, "invalid_policy", "Policy must be a JSON object");
  }
  const allowed = new Set(["agent", "retainDays", "maxHistory", "action"]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new StoragePolicyError(400, "invalid_policy", `Unknown policy field "${key}"`);
    }
  }
  if (raw.agent !== "codex" && raw.agent !== "claude" && raw.agent !== "agy") {
    throw new StoragePolicyError(
      400,
      "unsupported_agent",
      "Policy agent must be codex, claude, or agy",
    );
  }
  if (
    raw.action !== "archive" &&
    raw.action !== "delete-archived" &&
    raw.action !== "delete-brain-artifacts"
  ) {
    throw new StoragePolicyError(
      400,
      "unsupported_action",
      "Policy action must be archive, delete-archived, or delete-brain-artifacts",
    );
  }
  return {
    agent: raw.agent,
    retainDays: boundedInteger(raw.retainDays, "retainDays", 0, MAX_RETAIN_DAYS),
    maxHistory: boundedInteger(raw.maxHistory, "maxHistory", 0, MAX_HISTORY),
    action: raw.action,
  };
}

function historyRoot(
  agent: StoragePolicyAgent,
  overrides?: StorageScanOverrides,
): { root: string | null; homeDir: string } {
  const paths = resolveLocalStoragePaths(overrides);
  const roots = paths.roots[agent];
  const candidates =
    agent === "codex"
      ? roots.map((root) => path.join(root, "sessions"))
      : roots.map((root) => path.join(root, "projects"));
  const existing = candidates.filter((candidate) => {
    try {
      return fs.statSync(candidate).isDirectory();
    } catch {
      return false;
    }
  });
  return { root: existing[0] ?? null, homeDir: paths.homeDir };
}

function sessionIdFromFile(agent: StoragePolicyAgent, filePath: string): string | null {
  const base = path.basename(filePath).replace(/\.jsonl$/i, "");
  if (agent === "codex") {
    const match = base.match(
      /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i,
    );
    return match?.[1] ?? null;
  }
  return base || null;
}

function resolvePolicyRoot(
  host: HostRow,
  policy: StorageRetentionPolicy,
  overrides?: StorageScanOverrides,
): { root: string | null; homeDir: string } {
  const paths = resolveLocalStoragePaths(overrides);
  if (policy.action === "delete-archived") {
    const baseDataDir = overrides?.dataDir ?? env.dataDir;
    const candidate = path.join(baseDataDir, "storage-archive", host.id, policy.agent);
    try {
      return {
        root: fs.statSync(candidate).isDirectory() ? candidate : null,
        homeDir: baseDataDir,
      };
    } catch {
      return { root: null, homeDir: baseDataDir };
    }
  }
  if (policy.action === "delete-brain-artifacts") {
    if (policy.agent !== "agy") return { root: null, homeDir: paths.homeDir };
    const candidates = paths.roots.agy.map((root) => path.join(root, "brain"));
    const existing = candidates.filter((candidate) => {
      try {
        return fs.statSync(candidate).isDirectory();
      } catch {
        return false;
      }
    });
    return { root: existing[0] ?? null, homeDir: paths.homeDir };
  }
  return historyRoot(policy.agent, overrides);
}

function scanHistoryFiles(
  agent: StoragePolicyAgent,
  root: string,
  action: StoragePolicyAction = "archive",
): { files: PolicyFile[]; skippedProtected: number } {
  const files: PolicyFile[] = [];
  let skippedProtected = 0;
  let visited = 0;
  const walk = (dir: string): void => {
    if (visited >= MAX_SCAN_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visited >= MAX_SCAN_FILES) return;
      visited += 1;
      if (entry.isSymbolicLink()) continue;
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      if (action === "archive" && !entry.name.toLowerCase().endsWith(".jsonl")) continue;
      if (isStrictlyProtectedStorageFile(entry.name)) {
        skippedProtected += 1;
        continue;
      }
      try {
        const realRoot = fs.realpathSync(root);
        const realFile = fs.realpathSync(absolute);
        const relative = path.relative(realRoot, realFile);
        if (
          relative === "" ||
          relative.startsWith(`..${path.sep}`) ||
          relative === ".." ||
          path.isAbsolute(relative)
        ) {
          continue;
        }
        const relPosix = relative.replace(/\\/g, "/");
        if (action === "delete-brain-artifacts" && !isNonCriticalBrainArtifact(relPosix)) {
          skippedProtected += 1;
          continue;
        }
        const stat = fs.lstatSync(realFile);
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        files.push({
          absolutePath: realFile,
          relativePath: relPosix,
          sessionId: action === "archive" ? sessionIdFromFile(agent, realFile) : null,
          bytes: stat.size,
          modifiedAt: Math.round(stat.mtimeMs),
        });
      } catch {
        /* a session may disappear or be unreadable between scan and stat */
      }
    }
  };
  walk(root);
  return { files, skippedProtected };
}

function partitionFiles(
  files: readonly PolicyFile[],
  policy: StorageRetentionPolicy,
  activeSessionIds: ReadonlySet<string>,
  now: number,
): {
  keep: PolicyFile[];
  archive: PolicyFile[];
  excludedActive: number;
  excludedRecent: number;
} {
  const ordered = [...files].sort((left, right) => right.modifiedAt - left.modifiedAt);
  const cutoff = policy.retainDays > 0 ? now - policy.retainDays * 86_400_000 : null;
  const keep = new Set<PolicyFile>();
  ordered.forEach((file, index) => {
    if (policy.maxHistory > 0 && index < policy.maxHistory) keep.add(file);
    if (cutoff !== null && file.modifiedAt >= cutoff) keep.add(file);
  });
  const archive: PolicyFile[] = [];
  let excludedActive = 0;
  let excludedRecent = 0;
  for (const file of ordered) {
    if (keep.has(file)) continue;
    if (file.sessionId && activeSessionIds.has(file.sessionId)) {
      excludedActive += 1;
      continue;
    }
    if (now - file.modifiedAt < RECENT_GUARD_MS) {
      excludedRecent += 1;
      continue;
    }
    archive.push(file);
  }
  return {
    keep: ordered.filter((file) => keep.has(file)),
    archive,
    excludedActive,
    excludedRecent,
  };
}

function normalizeActiveIds(ids: readonly string[]): Set<string> {
  const set = new Set<string>();
  for (const raw of ids) {
    const value = String(raw ?? "").trim();
    if (!value) continue;
    set.add(value.replace(/^(?:codex|claude|agy):/, ""));
  }
  return set;
}

function unsupportedPreview(
  host: HostRow,
  policy: StorageRetentionPolicy,
  reason: string,
): StoragePolicyPreview {
  return {
    hostId: host.id,
    agent: policy.agent,
    supported: false,
    reason,
    action: policy.action,
    retainDays: policy.retainDays,
    maxHistory: policy.maxHistory,
    scannedAt: Date.now(),
    root: null,
    totalFiles: 0,
    totalBytes: 0,
    keepFiles: 0,
    keepBytes: 0,
    archiveFiles: 0,
    archiveBytes: 0,
    excludedActive: 0,
    excludedRecent: 0,
    files: [],
    warnings: [reason],
  };
}

export function previewStoragePolicy(
  host: HostRow,
  rawPolicy: unknown,
  options: {
    now?: number;
    overrides?: StorageScanOverrides;
    activeSessionIds?: readonly string[];
  } = {},
): StoragePolicyPreview {
  const policy = parseStorageRetentionPolicy(rawPolicy);
  if (host.config.kind !== "local") {
    return unsupportedPreview(host, policy, "platform_unsupported");
  }
  if (policy.action === "archive" && policy.agent === "agy") {
    return unsupportedPreview(host, policy, "native_compaction_unsupported");
  }
  if (policy.action === "delete-brain-artifacts" && policy.agent !== "agy") {
    return unsupportedPreview(host, policy, "brain_artifacts_agy_only");
  }
  const now = options.now ?? Date.now();
  const { root, homeDir } = resolvePolicyRoot(host, policy, options.overrides);
  if (!root) {
    return unsupportedPreview(
      host,
      policy,
      policy.action === "delete-archived"
        ? "archive_not_found"
        : policy.action === "delete-brain-artifacts"
          ? "brain_not_found"
          : "history_not_found",
    );
  }
  const scanned = scanHistoryFiles(policy.agent, root, policy.action);
  const files = scanned.files;
  const active = normalizeActiveIds(options.activeSessionIds ?? []);
  const result = partitionFiles(files, policy, active, now);
  const totalBytes = files.reduce((acc, file) => acc + file.bytes, 0);
  const keepBytes = result.keep.reduce((acc, file) => acc + file.bytes, 0);
  const archiveBytes = result.archive.reduce((acc, file) => acc + file.bytes, 0);
  const displayRoot = root.startsWith(homeDir)
    ? `${policy.action === "delete-archived" ? "~data" : "~"}${root.slice(homeDir.length).replace(/\\/g, "/")}`
    : root.replace(/\\/g, "/");
  const warnings: string[] = [];
  if (files.length >= MAX_SCAN_FILES) warnings.push("scan_limit_reached");
  if (result.excludedRecent > 0) warnings.push("recent_files_excluded");
  if (scanned.skippedProtected > 0) warnings.push("protected_files_skipped");
  return {
    hostId: host.id,
    agent: policy.agent,
    supported: true,
    reason: null,
    action: policy.action,
    retainDays: policy.retainDays,
    maxHistory: policy.maxHistory,
    scannedAt: now,
    root: displayRoot,
    totalFiles: files.length,
    totalBytes,
    keepFiles: result.keep.length,
    keepBytes,
    archiveFiles: result.archive.length,
    archiveBytes,
    excludedActive: result.excludedActive,
    excludedRecent: result.excludedRecent,
    files: result.archive.slice(0, MAX_PREVIEW_FILES).map((file) => ({
      relativePath: file.relativePath,
      bytes: file.bytes,
      modifiedAt: file.modifiedAt,
      sessionId: file.sessionId,
    })),
    warnings,
  };
}

function safeArchiveTarget(
  base: string,
  relativePath: string,
): string {
  const target = path.resolve(base, relativePath);
  const root = path.resolve(base);
  const rel = path.relative(root, target);
  if (rel === "" || rel.startsWith(`..${path.sep}`) || rel === ".." || path.isAbsolute(rel)) {
    throw new StoragePolicyError(400, "invalid_path", "Archive target escaped its root");
  }
  return target;
}

export function executeStoragePolicy(
  host: HostRow,
  rawPolicy: unknown,
  options: {
    confirmed?: boolean;
    doubleConfirmed?: boolean;
    now?: number;
    overrides?: StorageScanOverrides;
    activeSessionIds?: readonly string[];
  } = {},
): StoragePolicyExecuteResult {
  if (options.confirmed !== true) {
    throw new StoragePolicyError(
      400,
      "confirmation_required",
      "Storage policy execution requires explicit confirmation",
    );
  }
  const policy = parseStorageRetentionPolicy(rawPolicy);
  const isDestructive =
    policy.action === "delete-archived" || policy.action === "delete-brain-artifacts";
  if (isDestructive && options.doubleConfirmed !== true) {
    throw new StoragePolicyError(
      400,
      "double_confirmation_required",
      "Permanent retention cleanup requires explicit double confirmation",
    );
  }
  const preview = previewStoragePolicy(host, rawPolicy, options);
  if (!preview.supported) {
    throw new StoragePolicyError(
      409,
      preview.reason ?? "unsupported",
      "Storage policy is not supported for this Host or history layout",
    );
  }
  const now = options.now ?? Date.now();
  const { root } = resolvePolicyRoot(host, policy, options.overrides);
  if (!root) {
    throw new StoragePolicyError(409, "history_not_found", "Target storage directory was not found");
  }
  const scanned = scanHistoryFiles(policy.agent, root, policy.action);
  const active = normalizeActiveIds(options.activeSessionIds ?? []);
  const selected = partitionFiles(scanned.files, policy, active, now).archive;
  const baseDataDir = options.overrides?.dataDir ?? env.dataDir;
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
  const archiveDir = path.join(baseDataDir, "storage-archive", host.id, policy.agent, stamp);
  let archivedFiles = 0;
  let archivedBytes = 0;
  let deletedFiles = 0;
  let deletedBytes = 0;
  let skippedActive = 0;
  let skippedProtected = scanned.skippedProtected;
  const warnings: string[] = [];
  for (const file of selected) {
    if (isStrictlyProtectedStorageFile(file.relativePath)) {
      skippedProtected += 1;
      continue;
    }
    if (policy.action === "delete-brain-artifacts" && !isNonCriticalBrainArtifact(file.relativePath)) {
      skippedProtected += 1;
      continue;
    }
    const absolute = safeArchiveTarget(root, file.relativePath);
    try {
      const stat = fs.lstatSync(absolute);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        warnings.push("changed_file_skipped");
        continue;
      }
      if (now - stat.mtimeMs < RECENT_GUARD_MS) {
        skippedActive += 1;
        continue;
      }
      if (isDestructive) {
        fs.unlinkSync(absolute);
        deletedFiles += 1;
        deletedBytes += stat.size;
      } else {
        const target = safeArchiveTarget(archiveDir, file.relativePath);
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        try {
          fs.renameSync(absolute, target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
          fs.copyFileSync(absolute, target);
          fs.unlinkSync(absolute);
        }
        archivedFiles += 1;
        archivedBytes += stat.size;
      }
    } catch {
      warnings.push(isDestructive ? "delete_failed" : "move_failed");
    }
  }
  return {
    hostId: host.id,
    agent: policy.agent,
    action: policy.action,
    archivedFiles,
    archivedBytes,
    deletedFiles,
    deletedBytes,
    skippedActive,
    skippedProtected,
    archiveDir:
      !isDestructive && archiveDir.startsWith(baseDataDir)
        ? `~data/storage-archive/${path.relative(baseDataDir, archiveDir).replace(/\\/g, "/")}`
        : null,
    warnings: [...new Set(warnings)],
  };
}

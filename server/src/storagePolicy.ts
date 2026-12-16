import fs from "node:fs";
import path from "node:path";
import type { HostRow } from "./db.js";
import { env } from "./env.js";
import {
  resolveLocalStoragePaths,
  type StorageScanOverrides,
} from "./deviceStoragePaths.js";

export type StoragePolicyAgent = "codex" | "claude" | "agy";
export type StoragePolicyAction = "archive";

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
  archivedFiles: number;
  archivedBytes: number;
  skippedActive: number;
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
  if (raw.action !== "archive") {
    throw new StoragePolicyError(
      400,
      "unsupported_action",
      "Only non-destructive archive is supported for provider history",
    );
  }
  return {
    agent: raw.agent,
    retainDays: boundedInteger(raw.retainDays, "retainDays", 0, MAX_RETAIN_DAYS),
    maxHistory: boundedInteger(raw.maxHistory, "maxHistory", 0, MAX_HISTORY),
    action: "archive",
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

function scanHistoryFiles(
  agent: StoragePolicyAgent,
  root: string,
): PolicyFile[] {
  const files: PolicyFile[] = [];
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
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".jsonl")) continue;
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
        const stat = fs.lstatSync(realFile);
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        files.push({
          absolutePath: realFile,
          relativePath: relative.replace(/\\/g, "/"),
          sessionId: sessionIdFromFile(agent, realFile),
          bytes: stat.size,
          modifiedAt: Math.round(stat.mtimeMs),
        });
      } catch {
        /* a session may disappear or be unreadable between scan and stat */
      }
    }
  };
  walk(root);
  return files;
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
  if (policy.agent === "agy") {
    return unsupportedPreview(host, policy, "native_compaction_unsupported");
  }
  const now = options.now ?? Date.now();
  const { root, homeDir } = historyRoot(policy.agent, options.overrides);
  if (!root) {
    return unsupportedPreview(host, policy, "history_not_found");
  }
  const files = scanHistoryFiles(policy.agent, root);
  const active = normalizeActiveIds(options.activeSessionIds ?? []);
  const result = partitionFiles(files, policy, active, now);
  const totalBytes = files.reduce((acc, file) => acc + file.bytes, 0);
  const keepBytes = result.keep.reduce((acc, file) => acc + file.bytes, 0);
  const archiveBytes = result.archive.reduce((acc, file) => acc + file.bytes, 0);
  return {
    hostId: host.id,
    agent: policy.agent,
    supported: true,
    reason: null,
    action: policy.action,
    retainDays: policy.retainDays,
    maxHistory: policy.maxHistory,
    scannedAt: now,
    root: root.startsWith(homeDir)
      ? `~${root.slice(homeDir.length).replace(/\\/g, "/")}`
      : root.replace(/\\/g, "/"),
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
    warnings:
      files.length >= MAX_SCAN_FILES
        ? ["scan_limit_reached"]
        : result.excludedRecent > 0
          ? ["recent_files_excluded"]
          : [],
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
  const preview = previewStoragePolicy(host, rawPolicy, options);
  if (!preview.supported) {
    throw new StoragePolicyError(
      409,
      preview.reason ?? "unsupported",
      "Storage policy is not supported for this Host or history layout",
    );
  }
  const policy = parseStorageRetentionPolicy(rawPolicy);
  const now = options.now ?? Date.now();
  const { root } = historyRoot(policy.agent, options.overrides);
  if (!root) {
    throw new StoragePolicyError(409, "history_not_found", "Provider history directory was not found");
  }
  const files = scanHistoryFiles(policy.agent, root);
  const active = normalizeActiveIds(options.activeSessionIds ?? []);
  const selected = partitionFiles(files, policy, active, now).archive;
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
  const archiveDir = path.join(
    env.dataDir,
    "storage-archive",
    host.id,
    policy.agent,
    stamp,
  );
  let archivedFiles = 0;
  let archivedBytes = 0;
  let skippedActive = 0;
  const warnings: string[] = [];
  for (const file of selected) {
    const absolute = path.join(root, file.relativePath);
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
    } catch {
      warnings.push("move_failed");
    }
  }
  return {
    hostId: host.id,
    agent: policy.agent,
    archivedFiles,
    archivedBytes,
    skippedActive,
    archiveDir: archiveDir.startsWith(env.dataDir)
      ? `~data/storage-archive/${path.relative(env.dataDir, archiveDir).replace(/\\/g, "/")}`
      : null,
    warnings: [...new Set(warnings)],
  };
}

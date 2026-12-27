import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { HostRow } from "./db.js";
import {
  clearStorageDirLedger,
  deletePersistedStorageReport,
  getPersistedStorageReport,
  loadStorageDirLedger,
  pruneStorageDirLedger,
  upsertPersistedStorageReport,
  upsertStorageDirLedgerBatch,
  type StorageDirLedgerEntry,
} from "./db/deviceStorageSchema.js";
import { runRemoteAsync } from "./rpc/host-remote-exec.js";
import {
  displayStoragePath,
  remoteStorageRootsScript,
  resolveLocalStoragePaths,
  type StorageAgentId,
  type StoragePathStatus,
  type StorageScanOverrides,
} from "./deviceStoragePaths.js";

export interface StorageCategoryEntry {
  id: string;
  agent: StorageAgentId;
  labelKey: string;
  path: string;
  bytes: number;
  fileCount: number;
  cleanable: boolean;
  protectedReasonKey: string | null;
}

export interface AgentStorageBucket {
  agent: StorageAgentId;
  rootPath: string;
  exists: boolean;
  pathStatus: StoragePathStatus;
  observedPaths: string[];
  totalBytes: number;
  reclaimableBytes: number;
  protectedBytes: number;
  fileCount: number;
  categories: StorageCategoryEntry[];
}

export interface DeviceStorageReport {
  hostId: string;
  hostName: string;
  hostKind: string;
  scannedAt: number;
  scanMethod: "local-fs" | "ssh-python" | "ssh-du";
  homeDir: string | null;
  totalBytes: number;
  reclaimableBytes: number;
  protectedBytes: number;
  agents: AgentStorageBucket[];
  warnings: string[];
  stale?: boolean;
  refreshing?: boolean;
  ledgerHits?: number;
  ledgerMisses?: number;
}

export interface StorageCleanupItemResult {
  categoryId: string;
  freedBytes: number;
  removedFiles: number;
  error?: string;
}

export interface DeviceStorageCleanupResult {
  hostId: string;
  freedBytes: number;
  removedFiles: number;
  results: StorageCleanupItemResult[];
}

export class DeviceStorageError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "DeviceStorageError";
  }
}

interface CleanableSpec {
  id: string;
  agent: StorageAgentId;
  labelKey: string;
  relSubdirs: readonly string[];
}

export const CLEANABLE_STORAGE_SPECS: readonly CleanableSpec[] = [
  { id: "codex.logs", agent: "codex", labelKey: "settings.storage.cat.codexLogs", relSubdirs: ["log", "logs"] },
  { id: "codex.cache", agent: "codex", labelKey: "settings.storage.cat.codexCache", relSubdirs: ["cache", "tmp"] },
  { id: "agy.logs", agent: "agy", labelKey: "settings.storage.cat.agyLogs", relSubdirs: ["logs", "tmp"] },
  { id: "agy.cache", agent: "agy", labelKey: "settings.storage.cat.agyCache", relSubdirs: ["cache"] },
  { id: "claude.debug", agent: "claude", labelKey: "settings.storage.cat.claudeDebug", relSubdirs: ["debug"] },
  { id: "claude.shellSnapshots", agent: "claude", labelKey: "settings.storage.cat.claudeCache", relSubdirs: ["shell-snapshots", "paste-cache", "statsig", "cache"] },
  { id: "paseo.logs", agent: "paseo", labelKey: "settings.storage.cat.paseoLogs", relSubdirs: ["logs", "log", "cache", "tmp"] },
  { id: "sovrel.handoffArchives", agent: "sovrel", labelKey: "settings.storage.cat.sovrelArchives", relSubdirs: ["handoff-archives"] },
  { id: "sovrel.tmpLogs", agent: "sovrel", labelKey: "settings.storage.cat.sovrelTmpLogs", relSubdirs: ["tmp", "logs", "cache"] },
];

const CLEANABLE_SPEC_MAP = new Map<string, CleanableSpec>(
  CLEANABLE_STORAGE_SPECS.map((spec) => [spec.id, spec]),
);

const CACHE_TTL_MS = 30_000;
const reportCache = new Map<string, DeviceStorageReport>();
const inFlightScans = new Map<string, Promise<DeviceStorageReport>>();

const LEDGER_BUCKET_PARENTS = new Set([
  "sessions", "projects", "brain", "archive", "transcripts", "handoff-archives", "log", "logs",
]);

export function isProtectedFilename(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower === "auth.json" || lower === "credentials.json" || lower === ".credentials.json") {
    return true;
  }
  return /\.(db|sqlite|sqlite3)(-wal|-shm|-journal)?$/i.test(lower);
}

interface SinglePassWalkContext {
  budget: { remaining: number };
  ledger: Map<string, StorageDirLedgerEntry> | null;
  ledgerUpdates: StorageDirLedgerEntry[];
  ledgerHits: number;
  ledgerMisses: number;
  specTotals: Map<string, { bytes: number; files: number; hitPath: string | null }>;
  specDirMap: Map<string, string>;
}

function walkSinglePass(
  dirPath: string,
  ctx: SinglePassWalkContext,
  activeSpecId: string | null,
  isBucketChild: boolean,
): { bytes: number; files: number } {
  if (ctx.budget.remaining <= 0) return { bytes: 0, files: 0 };
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dirPath);
  } catch {
    return { bytes: 0, files: 0 };
  }
  if (stat.isSymbolicLink()) return { bytes: 0, files: 0 };
  if (stat.isFile()) return { bytes: stat.size, files: 1 };
  if (!stat.isDirectory()) return { bytes: 0, files: 0 };

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return { bytes: 0, files: 0 };
  }

  // Skip re-walking unchanged historical session/log bucket dirs via ledger.
  const normKey = process.platform === "win32" ? dirPath.toLowerCase() : dirPath;
  const matchedSpec = ctx.specDirMap.get(normKey) ?? activeSpecId;
  if (matchedSpec) {
    const slot = ctx.specTotals.get(matchedSpec);
    if (slot && !slot.hitPath) slot.hitPath = dirPath;
  }

  if (isBucketChild && ctx.ledger) {
    const cached = ctx.ledger.get(normKey);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.entryCount === entries.length) {
      ctx.ledgerHits += 1;
      if (matchedSpec) {
        const slot = ctx.specTotals.get(matchedSpec);
        if (slot) {
          slot.bytes += cached.bytes;
          slot.files += cached.files;
        }
      }
      return { bytes: cached.bytes, files: cached.files };
    }
    ctx.ledgerMisses += 1;
  }

  const baseName = path.basename(dirPath).toLowerCase();
  const childrenAreBuckets = isBucketChild || LEDGER_BUCKET_PARENTS.has(baseName);
  let bytes = 0;
  let files = 0;
  let specDirectBytes = 0;
  let specDirectFiles = 0;

  for (const entry of entries) {
    if (ctx.budget.remaining <= 0) break;
    ctx.budget.remaining -= 1;
    if (entry.isSymbolicLink()) continue;
    const child = path.join(dirPath, entry.name);
    if (entry.isFile()) {
      try {
        const sz = fs.lstatSync(child).size;
        bytes += sz;
        files += 1;
        if (matchedSpec) {
          specDirectBytes += sz;
          specDirectFiles += 1;
        }
      } catch {
        /* skip transient file */
      }
    } else if (entry.isDirectory()) {
      const childNorm = process.platform === "win32" ? child.toLowerCase() : child;
      const childSpec = ctx.specDirMap.get(childNorm) ?? matchedSpec;
      const sub = walkSinglePass(child, ctx, childSpec, childrenAreBuckets);
      bytes += sub.bytes;
      files += sub.files;
    }
  }

  if (matchedSpec && (specDirectBytes > 0 || specDirectFiles > 0)) {
    const slot = ctx.specTotals.get(matchedSpec);
    if (slot) {
      slot.bytes += specDirectBytes;
      slot.files += specDirectFiles;
    }
  }

  if (isBucketChild && ctx.ledger) {
    ctx.ledgerUpdates.push({
      dirPath: normKey,
      mtimeMs: stat.mtimeMs,
      entryCount: entries.length,
      bytes,
      files,
    });
  }
  return { bytes, files };
}

function realWithin(parent: string, child: string): boolean {
  try {
    const pReal = fs.realpathSync(parent);
    const cReal = fs.realpathSync(child);
    const rel = path.relative(pReal, cReal);
    return (
      rel === "" ||
      (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel))
    );
  } catch {
    return false;
  }
}

export function scanLocalDeviceStorage(
  host: HostRow,
  overrides?: StorageScanOverrides,
  ledgerOptions?: { database?: DatabaseSync; persistLedger?: boolean },
): DeviceStorageReport {
  const paths = resolveLocalStoragePaths(overrides);
  const roots = paths.roots;
  const agents: AgentStorageBucket[] = [];
  let grandTotal = 0;
  let grandReclaimable = 0;
  let grandProtected = 0;

  const useLedger = !overrides || Boolean(ledgerOptions?.database);
  const ledger = useLedger ? loadStorageDirLedger(host.userId, host.id, ledgerOptions?.database) : null;
  const allLedgerUpdates: StorageDirLedgerEntry[] = [];
  let totalLedgerHits = 0;
  let totalLedgerMisses = 0;

  for (const agent of ["codex", "agy", "claude", "paseo", "sovrel"] as const) {
    const dirs = roots[agent];
    const specs = CLEANABLE_STORAGE_SPECS.filter((s) => s.agent === agent);
    const specTotals = new Map<string, { bytes: number; files: number; hitPath: string | null }>(
      specs.map((spec) => [spec.id, { bytes: 0, files: 0, hitPath: null }]),
    );
    const specDirMap = new Map<string, string>();
    for (const root of dirs) {
      if (!fs.existsSync(root)) continue;
      for (const spec of specs) {
        for (const sub of spec.relSubdirs) {
          const target = path.join(root, sub);
          if (!fs.existsSync(target) || !realWithin(root, target)) continue;
          const key = process.platform === "win32" ? target.toLowerCase() : target;
          if (!specDirMap.has(key)) specDirMap.set(key, spec.id);
        }
      }
    }

    const ctx: SinglePassWalkContext = {
      budget: { remaining: 150_000 },
      ledger,
      ledgerUpdates: allLedgerUpdates,
      ledgerHits: 0,
      ledgerMisses: 0,
      specTotals,
      specDirMap,
    };

    let exists = false;
    let totalBytes = 0;
    let totalFiles = 0;
    for (const root of dirs) {
      if (fs.existsSync(root)) {
        exists = true;
        const st = walkSinglePass(root, ctx, null, false);
        totalBytes += st.bytes;
        totalFiles += st.files;
      }
    }
    totalLedgerHits += ctx.ledgerHits;
    totalLedgerMisses += ctx.ledgerMisses;

    const categories: StorageCategoryEntry[] = [];
    let reclaimableBytes = 0;
    let cleanableFiles = 0;
    for (const spec of specs) {
      const slot = specTotals.get(spec.id)!;
      reclaimableBytes += slot.bytes;
      cleanableFiles += slot.files;
      categories.push({
        id: spec.id,
        agent,
        labelKey: spec.labelKey,
        path: slot.hitPath ?? path.join(dirs[0]!, spec.relSubdirs[0]!),
        bytes: slot.bytes,
        fileCount: slot.files,
        cleanable: true,
        protectedReasonKey: null,
      });
    }

    const protectedBytes = Math.max(0, totalBytes - reclaimableBytes);
    const protectedFiles = Math.max(0, totalFiles - cleanableFiles);
    categories.unshift({
      id: `${agent}.protected`,
      agent,
      labelKey: `settings.storage.cat.${agent}Protected`,
      path: dirs.join(" · "),
      bytes: protectedBytes,
      fileCount: protectedFiles,
      cleanable: false,
      protectedReasonKey: `settings.storage.protectedReason.${agent}`,
    });

    grandTotal += totalBytes;
    grandReclaimable += reclaimableBytes;
    grandProtected += protectedBytes;

    agents.push({
      agent,
      rootPath: dirs.map((dir) => displayStoragePath(dir, paths.homeDir)).join(" · "),
      exists,
      pathStatus: paths.status[agent],
      observedPaths: dirs
        .filter((dir) => fs.existsSync(dir))
        .map((dir) => displayStoragePath(dir, paths.homeDir)),
      totalBytes,
      reclaimableBytes,
      protectedBytes,
      fileCount: totalFiles,
      categories,
    });
  }

  if (useLedger && ledgerOptions?.persistLedger !== false && allLedgerUpdates.length > 0) {
    try {
      upsertStorageDirLedgerBatch(host.userId, host.id, allLedgerUpdates, ledgerOptions?.database);
      pruneStorageDirLedger(host.userId, host.id, 3000, ledgerOptions?.database);
    } catch {
      /* ledger persistence is best-effort */
    }
  }

  return {
    hostId: host.id,
    hostName: host.config.name,
    hostKind: host.config.kind,
    scannedAt: Date.now(),
    scanMethod: "local-fs",
    homeDir: paths.homeDir,
    totalBytes: grandTotal,
    reclaimableBytes: grandReclaimable,
    protectedBytes: grandProtected,
    agents,
    warnings: [],
    ledgerHits: totalLedgerHits,
    ledgerMisses: totalLedgerMisses,
  };
}

export function parseDuFallbackOutput(
  host: HostRow,
  duStdout: string,
): DeviceStorageReport {
  const sizeByAgent = new Map<StorageAgentId, { bytes: number; path: string }>();
  for (const line of duStdout.split(/\r?\n/)) {
    const match = /^(\d+)\s+([a-z]+)\s+(.+)$/.exec(line.trim());
    if (!match) continue;
    const kb = Number.parseInt(match[1]!, 10) || 0;
    const agent = match[2] as StorageAgentId;
    const p = match[3]!.trim();
    const prev = sizeByAgent.get(agent);
    sizeByAgent.set(agent, {
      bytes: (prev?.bytes ?? 0) + kb * 1024,
      path: prev ? `${prev.path} · ${p}` : p,
    });
  }

  let totalBytes = 0;
  const agents: AgentStorageBucket[] = (["codex", "agy", "claude", "paseo", "sovrel"] as const).map(
    (agent) => {
      const hit = sizeByAgent.get(agent);
      const bytes = hit?.bytes ?? 0;
      totalBytes += bytes;
      return {
        agent,
        rootPath: hit?.path ?? `~/${agent}`,
        exists: Boolean(hit),
        pathStatus: hit ? "observed" : "not_found",
        observedPaths: hit?.path ? [hit.path] : [],
        totalBytes: bytes,
        reclaimableBytes: 0,
        protectedBytes: bytes,
        fileCount: 0,
        categories: [
          {
            id: `${agent}.protected`,
            agent,
            labelKey: `settings.storage.cat.${agent}Protected`,
            path: hit?.path ?? `~/${agent}`,
            bytes,
            fileCount: 0,
            cleanable: false,
            protectedReasonKey: `settings.storage.protectedReason.${agent}`,
          },
        ],
      };
    },
  );

  return {
    hostId: host.id,
    hostName: host.config.name,
    hostKind: host.config.kind,
    scannedAt: Date.now(),
    scanMethod: "ssh-du",
    homeDir: null,
    totalBytes,
    reclaimableBytes: 0,
    protectedBytes: totalBytes,
    agents,
    warnings: ["settings.storage.sshFallbackWarning"],
  };
}

function removeCleanableDirContents(dirPath: string): { freedBytes: number; removedFiles: number } {
  let freedBytes = 0;
  let removedFiles = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return { freedBytes: 0, removedFiles: 0 };
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isFile()) {
      if (isProtectedFilename(entry.name)) continue;
      try {
        const size = fs.lstatSync(full).size;
        fs.unlinkSync(full);
        freedBytes += size;
        removedFiles += 1;
      } catch {
        /* ignore single file lock */
      }
    } else if (entry.isDirectory()) {
      const sub = removeCleanableDirContents(full);
      freedBytes += sub.freedBytes;
      removedFiles += sub.removedFiles;
      try {
        if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
      } catch {
        /* non-empty dir retains protected files */
      }
    }
  }
  return { freedBytes, removedFiles };
}

function loadCachedReport(
  userId: string,
  hostId: string,
  database?: DatabaseSync,
): DeviceStorageReport | null {
  const cacheKey = `${userId}:${hostId}`;
  if (!database) {
    const mem = reportCache.get(cacheKey);
    if (mem) return mem;
  }
  try {
    const persisted = getPersistedStorageReport(userId, hostId, database);
    if (!persisted) return null;
    const parsed = JSON.parse(persisted.reportJson) as DeviceStorageReport;
    if (!database) reportCache.set(cacheKey, parsed);
    return parsed;
  } catch {
    return null;
  }
}

function saveCachedReport(
  host: HostRow,
  report: DeviceStorageReport,
  database?: DatabaseSync,
): void {
  const cacheKey = `${host.userId}:${host.id}`;
  if (!database) reportCache.set(cacheKey, report);
  try {
    upsertPersistedStorageReport(
      host.userId,
      host.id,
      report as unknown as { scannedAt: number; scanMethod: string; [key: string]: unknown },
      database,
    );
  } catch {
    /* report persistence is best-effort */
  }
}

async function performFreshStorageScan(
  host: HostRow,
  options: { overrides?: StorageScanOverrides; database?: DatabaseSync } = {},
): Promise<DeviceStorageReport> {
  if (host.config.kind === "local") {
    const report = scanLocalDeviceStorage(host, options.overrides, { database: options.database });
    if (!options.overrides || options.database) saveCachedReport(host, report, options.database);
    return report;
  }

  if (host.config.kind !== "ssh") {
    throw new DeviceStorageError(
      409,
      "platform_unsupported",
      "Device Storage inspection requires a local or SSH Host",
    );
  }

  const pyScript = [
    remoteStorageRootsScript(false),
    `specs = ${JSON.stringify(CLEANABLE_STORAGE_SPECS)}`,
    "out = []",
    "for agent in ['codex','agy','claude','paseo','sovrel']:",
    "  dirs = roots[agent]",
    "  aspecs = [x for x in specs if x['agent'] == agent]",
    "  exists = status.get(agent) in ('observed', 'permission_denied')",
    "  tb, tf, cap = 0, 0, 150000",
    "  spec_stats = {s['id']: [0, 0, None] for s in aspecs}",
    "  for d in dirs:",
    "    if not os.path.exists(d): continue",
    "    rd = os.path.realpath(d)",
    "    clean_map = []",
    "    for s in aspecs:",
    "      for sub in s['relSubdirs']:",
    "        t = os.path.join(d, sub)",
    "        if os.path.exists(t) and os.path.realpath(t).startswith(rd + os.sep):",
    "          clean_map.append((os.path.realpath(t), s['id']))",
    "          if spec_stats[s['id']][2] is None: spec_stats[s['id']][2] = t",
    "    for dp, _, fns in os.walk(d, followlinks=False):",
    "      rdp = os.path.realpath(dp)",
    "      sid = next((m[1] for m in clean_map if rdp == m[0] or rdp.startswith(m[0] + os.sep)), None)",
    "      for fn in fns:",
    "        if cap <= 0: break",
    "        cap -= 1",
    "        fp = os.path.join(dp, fn)",
    "        try:",
    "          if not os.path.islink(fp):",
    "            sz = os.path.getsize(fp); tb += sz; tf += 1",
    "            if sid: spec_stats[sid][0] += sz; spec_stats[sid][1] += 1",
    "        except Exception: pass",
    "  cats, rb, rf = [], 0, 0",
    "  for s in aspecs:",
    "    sb, sf, hp = spec_stats[s['id']]",
    "    rb += sb; rf += sf",
    "    cats.append({'id': s['id'], 'agent': agent, 'labelKey': s['labelKey'], 'path': hp or os.path.join(dirs[0], s['relSubdirs'][0]), 'bytes': sb, 'fileCount': sf, 'cleanable': True, 'protectedReasonKey': None})",
    "  pb = max(0, tb - rb); pf = max(0, tf - rf)",
    "  cats.insert(0, {'id': f'{agent}.protected', 'agent': agent, 'labelKey': f'settings.storage.cat.{agent}Protected', 'path': ' · '.join(dirs), 'bytes': pb, 'fileCount': pf, 'cleanable': False, 'protectedReasonKey': f'settings.storage.protectedReason.{agent}'})",
    "  observed = [display(d) for d in dirs if os.path.exists(d)]",
    "  out.append({'agent': agent, 'rootPath': ' · '.join([display(d) for d in dirs]), 'exists': exists, 'pathStatus': status.get(agent), 'observedPaths': observed, 'totalBytes': tb, 'reclaimableBytes': rb, 'protectedBytes': pb, 'fileCount': tf, 'categories': cats})",
    "print(json.dumps(out))",
  ].join("\n");

  const encoded = Buffer.from(pyScript, "utf8").toString("base64");
  const shCmd = `if command -v python3 >/dev/null 2>&1; then python3 -c "import base64; exec(base64.b64decode('${encoded}').decode('utf-8'))"; else echo "__DU_FALLBACK__"; for pair in "codex:$HOME/.codex" "agy:$HOME/.gemini/antigravity" "agy:$HOME/.gemini/antigravity-cli" "claude:$HOME/.claude" "paseo:$HOME/.paseo" "sovrel:\${CODEX_HUB_DATA:-$HOME/.codex-hub}"; do a="\${pair%%:*}"; p="\${pair#*:}"; [ -e "$p" ] && echo "$(du -sk "$p" 2>/dev/null | cut -f1) $a $p"; done; fi`;
  const remote = await runRemoteAsync(host.config, ["sh", "-c", shCmd], 20_000, 10);
  if (!remote.ok) {
    throw new DeviceStorageError(
      502,
      "ssh_scan_failed",
      `Failed to inspect storage on ${host.config.name}: ${(remote.stderr || remote.stdout || "SSH error").slice(0, 300)}`,
    );
  }

  const out = remote.stdout.trim();
  if (out.startsWith("__DU_FALLBACK__")) {
    const report = parseDuFallbackOutput(host, out.slice("__DU_FALLBACK__".length));
    saveCachedReport(host, report, options.database);
    return report;
  }

  let agents: AgentStorageBucket[];
  try {
    agents = JSON.parse(out) as AgentStorageBucket[];
  } catch {
    throw new DeviceStorageError(502, "invalid_remote_output", "Remote storage inspector returned malformed JSON");
  }

  const report: DeviceStorageReport = {
    hostId: host.id,
    hostName: host.config.name,
    hostKind: host.config.kind,
    scannedAt: Date.now(),
    scanMethod: "ssh-python",
    homeDir: null,
    totalBytes: agents.reduce((acc, a) => acc + a.totalBytes, 0),
    reclaimableBytes: agents.reduce((acc, a) => acc + a.reclaimableBytes, 0),
    protectedBytes: agents.reduce((acc, a) => acc + a.protectedBytes, 0),
    agents,
    warnings: [],
  };
  saveCachedReport(host, report, options.database);
  return report;
}

function startSingleFlightScan(
  host: HostRow,
  options: { overrides?: StorageScanOverrides; database?: DatabaseSync } = {},
): Promise<DeviceStorageReport> {
  const key = `${host.userId}:${host.id}`;
  const existing = inFlightScans.get(key);
  if (existing) return existing;
  const promise = performFreshStorageScan(host, options).finally(() => {
    if (inFlightScans.get(key) === promise) inFlightScans.delete(key);
  });
  inFlightScans.set(key, promise);
  return promise;
}

export async function inspectDeviceStorage(
  host: HostRow,
  options: { refresh?: boolean; overrides?: StorageScanOverrides; database?: DatabaseSync } = {},
): Promise<DeviceStorageReport> {
  if (!options.refresh && (!options.overrides || options.database)) {
    const persisted = loadCachedReport(host.userId, host.id, options.database);
    if (persisted) {
      const stale = Date.now() - persisted.scannedAt >= CACHE_TTL_MS;
      const cacheKey = `${host.userId}:${host.id}`;
      let refreshing = inFlightScans.has(cacheKey);
      if (stale && !refreshing) {
        refreshing = true;
        void startSingleFlightScan(host, options).catch(() => undefined);
      }
      return { ...persisted, stale, refreshing };
    }
  }

  if (options.overrides && !options.database) {
    return { ...(await performFreshStorageScan(host, options)), stale: false, refreshing: false };
  }
  const fresh = await startSingleFlightScan(host, options);
  return { ...fresh, stale: false, refreshing: false };
}

export async function cleanupDeviceStorage(
  host: HostRow,
  categoryIds: readonly string[],
  overrides?: StorageScanOverrides,
): Promise<DeviceStorageCleanupResult> {
  if (!Array.isArray(categoryIds) || categoryIds.length === 0) {
    throw new DeviceStorageError(400, "validation_failed", "categoryIds must be a non-empty array");
  }

  const specs: CleanableSpec[] = [];
  for (const id of categoryIds) {
    const cleanId = String(id ?? "").trim();
    if (cleanId.endsWith(".protected")) {
      throw new DeviceStorageError(
        403,
        "protected_category",
        `Category "${cleanId}" is protected and cannot be deleted`,
      );
    }
    const spec = CLEANABLE_SPEC_MAP.get(cleanId);
    if (!spec) {
      throw new DeviceStorageError(
        400,
        "unknown_category",
        `Unknown or disallowed storage cleanup category: ${cleanId}`,
      );
    }
    specs.push(spec);
  }

  reportCache.delete(`${host.userId}:${host.id}`);
  try {
    deletePersistedStorageReport(host.userId, host.id);
    clearStorageDirLedger(host.userId, host.id);
  } catch {
    /* cache invalidation is best-effort */
  }

  if (host.config.kind === "local") {
    const roots = resolveLocalStoragePaths(overrides).roots;
    const results: StorageCleanupItemResult[] = [];
    let freedBytes = 0;
    let removedFiles = 0;
    for (const spec of specs) {
      let catFreed = 0;
      let catFiles = 0;
      for (const root of roots[spec.agent]) {
        if (!fs.existsSync(root)) continue;
        for (const sub of spec.relSubdirs) {
          const target = path.join(root, sub);
          if (!fs.existsSync(target) || !realWithin(root, target)) continue;
          const res = removeCleanableDirContents(target);
          catFreed += res.freedBytes;
          catFiles += res.removedFiles;
        }
      }
      freedBytes += catFreed;
      removedFiles += catFiles;
      results.push({ categoryId: spec.id, freedBytes: catFreed, removedFiles: catFiles });
    }
    return { hostId: host.id, freedBytes, removedFiles, results };
  }

  if (host.config.kind !== "ssh") {
    throw new DeviceStorageError(409, "platform_unsupported", "Cleanup requires a local or SSH Host");
  }

  const pyScript = [
    "import json, os, re",
    remoteStorageRootsScript(false),
    `selected = ${JSON.stringify(specs)}`,
    "prot = re.compile(r'(\\.(db|sqlite|sqlite3)(-wal|-shm|-journal)?$)|^(auth|credentials|\\.credentials)\\.json$', re.I)",
    "results = []",
    "for s in selected:",
    "  cf, cr = 0, 0",
    "  for d in roots.get(s['agent'], []):",
    "    if not os.path.exists(d): continue",
    "    rd = os.path.realpath(d)",
    "    for sub in s['relSubdirs']:",
    "      t = os.path.join(d, sub)",
    "      if not os.path.exists(t) or not os.path.realpath(t).startswith(rd + os.sep): continue",
    "      for dp, dns, fns in os.walk(t, topdown=False, followlinks=False):",
    "        for fn in fns:",
    "          if prot.search(fn): continue",
    "          fp = os.path.join(dp, fn)",
    "          if os.path.islink(fp): continue",
    "          try: sz = os.path.getsize(fp); os.unlink(fp); cf += sz; cr += 1",
    "          except Exception: pass",
    "        for dn in dns:",
    "          subp = os.path.join(dp, dn)",
    "          try:",
    "            if not os.listdir(subp): os.rmdir(subp)",
    "          except Exception: pass",
    "  results.append({'categoryId': s['id'], 'freedBytes': cf, 'removedFiles': cr})",
    "print(json.dumps(results))",
  ].join("\n");

  const encoded = Buffer.from(pyScript, "utf8").toString("base64");
  const shCmd = `python3 -c "import base64; exec(base64.b64decode('${encoded}').decode('utf-8'))"`;
  const remote = await runRemoteAsync(host.config, ["sh", "-c", shCmd], 30_000, 10);
  if (!remote.ok) {
    throw new DeviceStorageError(502, "ssh_cleanup_failed", "Remote storage cleanup failed");
  }
  const results = JSON.parse(remote.stdout.trim()) as StorageCleanupItemResult[];
  return {
    hostId: host.id,
    freedBytes: results.reduce((a, r) => a + r.freedBytes, 0),
    removedFiles: results.reduce((a, r) => a + r.removedFiles, 0),
    results,
  };
}

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HostRow } from "./db.js";
import { env } from "./env.js";
import { runRemoteAsync } from "./rpc/host-remote-exec.js";

export type StorageAgentId = "codex" | "agy" | "claude" | "paseo" | "sovrel";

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
  totalBytes: number;
  reclaimableBytes: number;
  protectedBytes: number;
  agents: AgentStorageBucket[];
  warnings: string[];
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

export interface StorageScanOverrides {
  homeDir?: string;
  dataDir?: string;
  codexHome?: string;
}

export class DeviceStorageError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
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
  {
    id: "codex.logs",
    agent: "codex",
    labelKey: "settings.storage.cat.codexLogs",
    relSubdirs: ["log", "logs"],
  },
  {
    id: "codex.cache",
    agent: "codex",
    labelKey: "settings.storage.cat.codexCache",
    relSubdirs: ["cache", "tmp"],
  },
  {
    id: "agy.logs",
    agent: "agy",
    labelKey: "settings.storage.cat.agyLogs",
    relSubdirs: ["logs", "tmp"],
  },
  {
    id: "agy.cache",
    agent: "agy",
    labelKey: "settings.storage.cat.agyCache",
    relSubdirs: ["cache"],
  },
  {
    id: "claude.debug",
    agent: "claude",
    labelKey: "settings.storage.cat.claudeDebug",
    relSubdirs: ["debug"],
  },
  {
    id: "claude.shellSnapshots",
    agent: "claude",
    labelKey: "settings.storage.cat.claudeCache",
    relSubdirs: ["shell-snapshots", "paste-cache", "statsig", "cache"],
  },
  {
    id: "paseo.logs",
    agent: "paseo",
    labelKey: "settings.storage.cat.paseoLogs",
    relSubdirs: ["logs", "log", "cache", "tmp"],
  },
  {
    id: "sovrel.handoffArchives",
    agent: "sovrel",
    labelKey: "settings.storage.cat.sovrelArchives",
    relSubdirs: ["handoff-archives"],
  },
  {
    id: "sovrel.tmpLogs",
    agent: "sovrel",
    labelKey: "settings.storage.cat.sovrelTmpLogs",
    relSubdirs: ["tmp", "logs", "cache"],
  },
];

const CLEANABLE_SPEC_MAP = new Map<string, CleanableSpec>(
  CLEANABLE_STORAGE_SPECS.map((spec) => [spec.id, spec]),
);

const CACHE_TTL_MS = 30_000;
const reportCache = new Map<string, DeviceStorageReport>();

export function isProtectedFilename(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower === "auth.json" || lower === "credentials.json" || lower === ".credentials.json") {
    return true;
  }
  return /\.(db|sqlite|sqlite3)(-wal|-shm|-journal)?$/i.test(lower);
}

function statDirRecursive(dirPath: string, budget = { remaining: 150_000 }): { bytes: number; files: number } {
  if (budget.remaining <= 0) return { bytes: 0, files: 0 };
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dirPath);
  } catch {
    return { bytes: 0, files: 0 };
  }
  if (stat.isSymbolicLink()) return { bytes: 0, files: 0 };
  if (stat.isFile()) return { bytes: stat.size, files: 1 };
  if (!stat.isDirectory()) return { bytes: 0, files: 0 };

  let bytes = 0;
  let files = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return { bytes: 0, files: 0 };
  }

  for (const entry of entries) {
    if (budget.remaining <= 0) break;
    budget.remaining -= 1;
    if (entry.isSymbolicLink()) continue;
    const child = path.join(dirPath, entry.name);
    if (entry.isFile()) {
      try {
        bytes += fs.lstatSync(child).size;
        files += 1;
      } catch {
        /* skip transient file */
      }
    } else if (entry.isDirectory()) {
      const sub = statDirRecursive(child, budget);
      bytes += sub.bytes;
      files += sub.files;
    }
  }
  return { bytes, files };
}

function agentRoots(overrides?: StorageScanOverrides): Record<StorageAgentId, string[]> {
  const home = overrides?.homeDir ?? os.homedir();
  const codexRoot =
    overrides?.codexHome ?? (process.env.CODEX_HOME?.trim() || path.join(home, ".codex"));
  const sovrelRoot = overrides?.dataDir ?? env.dataDir;
  return {
    codex: [codexRoot],
    agy: [path.join(home, ".gemini", "antigravity"), path.join(home, ".gemini", "antigravity-cli")],
    claude: [path.join(home, ".claude")],
    paseo: [path.join(home, ".paseo")],
    sovrel: [sovrelRoot],
  };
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
): DeviceStorageReport {
  const roots = agentRoots(overrides);
  const agents: AgentStorageBucket[] = [];
  let grandTotal = 0;
  let grandReclaimable = 0;
  let grandProtected = 0;

  for (const agent of ["codex", "agy", "claude", "paseo", "sovrel"] as const) {
    const dirs = roots[agent];
    let exists = false;
    let totalBytes = 0;
    let totalFiles = 0;

    for (const root of dirs) {
      if (fs.existsSync(root)) {
        exists = true;
        const st = statDirRecursive(root);
        totalBytes += st.bytes;
        totalFiles += st.files;
      }
    }

    const specs = CLEANABLE_STORAGE_SPECS.filter((s) => s.agent === agent);
    const categories: StorageCategoryEntry[] = [];
    let reclaimableBytes = 0;
    let cleanableFiles = 0;

    for (const spec of specs) {
      let specBytes = 0;
      let specFiles = 0;
      const hitPaths: string[] = [];
      for (const root of dirs) {
        if (!fs.existsSync(root)) continue;
        for (const sub of spec.relSubdirs) {
          const target = path.join(root, sub);
          if (!fs.existsSync(target) || !realWithin(root, target)) continue;
          const st = statDirRecursive(target);
          specBytes += st.bytes;
          specFiles += st.files;
          hitPaths.push(target);
        }
      }
      reclaimableBytes += specBytes;
      cleanableFiles += specFiles;
      categories.push({
        id: spec.id,
        agent,
        labelKey: spec.labelKey,
        path: hitPaths[0] ?? path.join(dirs[0]!, spec.relSubdirs[0]!),
        bytes: specBytes,
        fileCount: specFiles,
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
      rootPath: dirs.join(" · "),
      exists,
      totalBytes,
      reclaimableBytes,
      protectedBytes,
      fileCount: totalFiles,
      categories,
    });
  }

  return {
    hostId: host.id,
    hostName: host.config.name,
    hostKind: host.config.kind,
    scannedAt: Date.now(),
    scanMethod: "local-fs",
    totalBytes: grandTotal,
    reclaimableBytes: grandReclaimable,
    protectedBytes: grandProtected,
    agents,
    warnings: [],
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

export async function inspectDeviceStorage(
  host: HostRow,
  options: { refresh?: boolean; overrides?: StorageScanOverrides } = {},
): Promise<DeviceStorageReport> {
  const cacheKey = `${host.userId}:${host.id}`;
  if (!options.refresh && !options.overrides) {
    const cached = reportCache.get(cacheKey);
    if (cached && Date.now() - cached.scannedAt < CACHE_TTL_MS) {
      return cached;
    }
  }

  if (host.config.kind === "local") {
    const report = scanLocalDeviceStorage(host, options.overrides);
    if (!options.overrides) reportCache.set(cacheKey, report);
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
    "import json, os",
    "home = os.path.expanduser('~')",
    "roots = {",
    "  'codex': [os.environ.get('CODEX_HOME') or os.path.join(home, '.codex')],",
    "  'agy': [os.path.join(home, '.gemini', 'antigravity'), os.path.join(home, '.gemini', 'antigravity-cli')],",
    "  'claude': [os.path.join(home, '.claude')],",
    "  'paseo': [os.path.join(home, '.paseo')],",
    "  'sovrel': [os.environ.get('CODEX_HUB_DATA') or os.path.join(home, '.codex-hub')],",
    "}",
    `specs = ${JSON.stringify(CLEANABLE_STORAGE_SPECS)}`,
    "def walk_size(p, cap=[150000]):",
    "  if not os.path.exists(p) or cap[0] <= 0: return 0, 0",
    "  b, c = 0, 0",
    "  for dp, dns, fns in os.walk(p, followlinks=False):",
    "    for fn in fns:",
    "      if cap[0] <= 0: return b, c",
    "      cap[0] -= 1",
    "      fp = os.path.join(dp, fn)",
    "      try:",
    "        if not os.path.islink(fp):",
    "          b += os.path.getsize(fp); c += 1",
    "      except Exception: pass",
    "  return b, c",
    "out = []",
    "for agent in ['codex','agy','claude','paseo','sovrel']:",
    "  dirs = roots[agent]",
    "  exists = any(os.path.exists(d) for d in dirs)",
    "  tb, tf = 0, 0",
    "  for d in dirs:",
    "    b, c = walk_size(d); tb += b; tf += c",
    "  cats, rb, rf = [], 0, 0",
    "  for s in [x for x in specs if x['agent'] == agent]:",
    "    sb, sf, hp = 0, 0, None",
    "    for d in dirs:",
    "      if not os.path.exists(d): continue",
    "      for sub in s['relSubdirs']:",
    "        t = os.path.join(d, sub)",
    "        if os.path.exists(t) and os.path.realpath(t).startswith(os.path.realpath(d)):",
    "          b, c = walk_size(t); sb += b; sf += c; hp = hp or t",
    "    rb += sb; rf += sf",
    "    cats.append({'id': s['id'], 'agent': agent, 'labelKey': s['labelKey'], 'path': hp or os.path.join(dirs[0], s['relSubdirs'][0]), 'bytes': sb, 'fileCount': sf, 'cleanable': True, 'protectedReasonKey': None})",
    "  pb = max(0, tb - rb); pf = max(0, tf - rf)",
    "  cats.insert(0, {'id': f'{agent}.protected', 'agent': agent, 'labelKey': f'settings.storage.cat.{agent}Protected', 'path': ' · '.join(dirs), 'bytes': pb, 'fileCount': pf, 'cleanable': False, 'protectedReasonKey': f'settings.storage.protectedReason.{agent}'})",
    "  out.append({'agent': agent, 'rootPath': ' · '.join(dirs), 'exists': exists, 'totalBytes': tb, 'reclaimableBytes': rb, 'protectedBytes': pb, 'fileCount': tf, 'categories': cats})",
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
    reportCache.set(cacheKey, report);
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
    totalBytes: agents.reduce((acc, a) => acc + a.totalBytes, 0),
    reclaimableBytes: agents.reduce((acc, a) => acc + a.reclaimableBytes, 0),
    protectedBytes: agents.reduce((acc, a) => acc + a.protectedBytes, 0),
    agents,
    warnings: [],
  };
  reportCache.set(cacheKey, report);
  return report;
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

  if (host.config.kind === "local") {
    const roots = agentRoots(overrides);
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
    "home = os.path.expanduser('~')",
    "roots = {",
    "  'codex': [os.environ.get('CODEX_HOME') or os.path.join(home, '.codex')],",
    "  'agy': [os.path.join(home, '.gemini', 'antigravity'), os.path.join(home, '.gemini', 'antigravity-cli')],",
    "  'claude': [os.path.join(home, '.claude')],",
    "  'paseo': [os.path.join(home, '.paseo')],",
    "  'sovrel': [os.environ.get('CODEX_HUB_DATA') or os.path.join(home, '.codex-hub')],",
    "}",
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

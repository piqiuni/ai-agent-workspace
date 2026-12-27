import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HostRow, WorkspaceRow } from "./db.js";
import { parseJsonStripBom } from "./jsonBom.js";
import { runRemoteAsync } from "./rpc/host-remote-exec.js";

export type DiscoveredWorkspaceSource = "codex" | "claude" | "agy" | "paseo";

export interface DiscoveredWorkspace {
  cwd: string;
  name: string;
  sources: DiscoveredWorkspaceSource[];
  discoveryNotes: string[];
  existsOnDisk: boolean;
  alreadyRegistered: boolean;
  registeredWorkspaceId: string | null;
  logicalProjectId: string | null;
  state: "new" | "registered-unassigned" | "imported";
}

export interface DiscoveredWorkspacesResult {
  hostId: string;
  hostName: string;
  scannedAt: number;
  workspaces: DiscoveredWorkspace[];
  warnings: string[];
}

const MAX_FILES_PER_SCAN = 200;
const MAX_READ_BYTES = 256 * 1024;
const MAX_HEAD_LINE_BYTES = 16 * 1024;

function isAbsoluteCandidate(value: string): boolean {
  return (
    value.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    /^\\\\[^\\]+\\[^\\]+/.test(value)
  );
}

function normalizeCompare(value: string): string {
  const clean = value.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[A-Za-z]:\//.test(clean) || clean.startsWith("//")
    ? clean.toLowerCase()
    : clean;
}

function isBroadRoot(value: string, homePath?: string | null): boolean {
  const normalized = value.replace(/\\/g, "/");
  if (normalized === "/") return true;
  if (/^[A-Za-z]:\/?$/.test(normalized)) return true;
  if (/^\/\/[^/]+\/[^/]+\/?$/.test(normalized)) return true;
  const comparable = normalizeCompare(normalized);
  if (homePath && comparable === normalizeCompare(homePath)) return true;
  return /^(?:\/home\/[^/]+|\/Users\/[^/]+|\/root|[A-Za-z]:\/Users\/[^/]+)\/?$/i.test(normalized);
}

function folderName(cwd: string): string {
  const base = cwd.replace(/\\/g, "/").replace(/\/+$/, "").split("/").filter(Boolean).at(-1);
  return (base || cwd).slice(0, 100);
}

function readBoundedText(filePath: string, maxBytes = MAX_READ_BYTES): string | null {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) return null;
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function readFirstLine(filePath: string): string | null {
  let fd: number | null = null;
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(MAX_HEAD_LINE_BYTES);
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    const text = buf.subarray(0, bytes).toString("utf8");
    const nl = text.indexOf("\n");
    return nl >= 0 ? text.slice(0, nl) : text;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore close failure */
      }
    }
  }
}

function collectJsonPaths(
  value: unknown,
  out: Set<string>,
  depth = 0,
): void {
  if (depth > 5 || out.size >= 120 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectJsonPaths(item, out, depth + 1);
    return;
  }
  const obj = value as Record<string, unknown>;
  for (const [key, val] of Object.entries(obj)) {
    const lk = key.toLowerCase();
    if (
      typeof val === "string" &&
      (lk === "cwd" ||
        lk === "workspacepath" ||
        lk === "workspace_path" ||
        lk === "projectcwd" ||
        lk === "project_cwd" ||
        lk === "root" ||
        lk === "rootpath" ||
        lk === "folder" ||
        lk === "path") &&
      val.trim().length > 2 &&
      val.trim().length < 1024 &&
      !val.includes("\0") &&
      isAbsoluteCandidate(val.trim())
    ) {
      out.add(val.trim());
    } else if (val && typeof val === "object") {
      collectJsonPaths(val, out, depth + 1);
    }
  }
}

function parseCodexConfigProjects(tomlText: string): string[] {
  const out: string[] = [];
  for (const line of tomlText.split(/\r?\n/)) {
    const trimmed = line.trim();
    const doubleMatch = /^\[\s*projects\s*\.\s*"((?:\\.|[^"\\])+)"\s*\]$/.exec(trimmed);
    if (doubleMatch) {
      out.push(doubleMatch[1]!.replace(/\\\\/g, "\\").replace(/\\"/g, '"'));
      continue;
    }
    const singleMatch = /^\[\s*projects\s*\.\s*'([^']+)'\s*\]$/.exec(trimmed);
    if (singleMatch) {
      out.push(singleMatch[1]!);
    }
  }
  return out;
}

function walkBoundedFiles(
  rootDir: string,
  predicate: (fileName: string) => boolean,
  budget = { remaining: MAX_FILES_PER_SCAN },
  out: string[] = [],
  depth = 0,
): string[] {
  if (depth > 5 || budget.remaining <= 0) return out;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (budget.remaining <= 0) break;
    if (entry.isSymbolicLink()) continue;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      walkBoundedFiles(full, predicate, budget, out, depth + 1);
    } else if (entry.isFile() && predicate(entry.name)) {
      budget.remaining -= 1;
      out.push(full);
    }
  }
  return out;
}

export function discoverLocalWorkspaces(options: {
  hostId: string;
  hostName: string;
  homeDir?: string;
  homePath?: string | null;
  existingWorkspaces?: readonly WorkspaceRow[];
}): DiscoveredWorkspacesResult {
  const homeDir = options.homeDir ?? os.homedir();
  const homePath = options.homePath ?? homeDir;
  const existing = options.existingWorkspaces ?? [];
  const existingByPath = new Map<string, WorkspaceRow>();
  for (const ws of existing) {
    existingByPath.set(normalizeCompare(ws.cwd), ws);
  }

  const found = new Map<
    string,
    { cwd: string; sources: Set<DiscoveredWorkspaceSource>; notes: Set<string> }
  >();
  const warnings: string[] = [];

  const record = (rawCwd: string, source: DiscoveredWorkspaceSource, note: string) => {
    const cwd = rawCwd.trim().replace(/[\\/]+$/, (m) => (rawCwd.length <= 3 ? m : ""));
    if (!cwd || cwd.includes("\0") || !isAbsoluteCandidate(cwd) || isBroadRoot(cwd, homePath)) {
      return;
    }
    const key = normalizeCompare(cwd);
    const slot = found.get(key);
    if (slot) {
      slot.sources.add(source);
      slot.notes.add(note);
    } else {
      found.set(key, { cwd, sources: new Set([source]), notes: new Set([note]) });
    }
  };

  // 1. Codex: ~/.codex/config.toml [projects] + ~/.codex/sessions/**/*.jsonl
  const codexHome = options.homeDir
    ? path.join(homeDir, ".codex")
    : process.env.CODEX_HOME?.trim() || path.join(homeDir, ".codex");
  const codexConfig = readBoundedText(path.join(codexHome, "config.toml"));
  if (codexConfig) {
    for (const p of parseCodexConfigProjects(codexConfig)) record(p, "codex", "codex config.toml");
  }
  const codexSessionsDir = path.join(codexHome, "sessions");
  if (fs.existsSync(codexSessionsDir)) {
    for (const file of walkBoundedFiles(codexSessionsDir, (n) => n.endsWith(".jsonl"))) {
      const line = readFirstLine(file);
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as { cwd?: unknown; payload?: { cwd?: unknown } };
        const cwd =
          typeof parsed.payload?.cwd === "string"
            ? parsed.payload.cwd
            : typeof parsed.cwd === "string"
              ? parsed.cwd
              : "";
        if (cwd) record(cwd, "codex", "codex sessions");
      } catch {
        /* ignore malformed session head */
      }
    }
  }

  // 2. Claude: ~/.claude.json projects + ~/.claude/projects/*/*.jsonl
  const claudeHome = options.homeDir
    ? path.join(homeDir, ".claude")
    : process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(homeDir, ".claude");
  const claudeJsonText = readBoundedText(path.join(homeDir, ".claude.json"), 1024 * 1024);
  if (claudeJsonText) {
    try {
      const parsed = parseJsonStripBom(claudeJsonText) as { projects?: unknown };
      if (parsed.projects && typeof parsed.projects === "object" && !Array.isArray(parsed.projects)) {
        for (const projectPath of Object.keys(parsed.projects as Record<string, unknown>)) {
          record(projectPath, "claude", "claude.json");
        }
      }
    } catch {
      warnings.push("Failed to parse ~/.claude.json");
    }
  }
  const claudeProjectsDir = path.join(claudeHome, "projects");
  if (fs.existsSync(claudeProjectsDir)) {
    for (const file of walkBoundedFiles(claudeProjectsDir, (n) => n.endsWith(".jsonl"), { remaining: 120 }, [], 0)) {
      const line = readFirstLine(file);
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as { cwd?: unknown };
        if (typeof parsed.cwd === "string" && parsed.cwd) {
          record(parsed.cwd, "claude", "claude projects");
        }
      } catch {
        /* ignore malformed line */
      }
    }
  }

  // 3. AGY: ~/.gemini/antigravity*
  const geminiDir = path.join(homeDir, ".gemini");
  if (fs.existsSync(geminiDir)) {
    try {
      for (const entry of fs.readdirSync(geminiDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith("antigravity")) continue;
        const agyDir = path.join(geminiDir, entry.name);
        for (const file of walkBoundedFiles(
          agyDir,
          (n) => (n.endsWith(".json") || n.endsWith(".jsonl")) && !/oauth|token|cred/i.test(n),
          { remaining: 100 },
          [],
          0,
        )) {
          if (file.endsWith(".jsonl")) {
            const line = readFirstLine(file);
            if (!line) continue;
            try {
              const paths = new Set<string>();
              collectJsonPaths(JSON.parse(line), paths);
              for (const p of paths) record(p, "agy", entry.name);
            } catch {
              /* ignore */
            }
          } else {
            const raw = readBoundedText(file);
            if (!raw) continue;
            try {
              const paths = new Set<string>();
              collectJsonPaths(parseJsonStripBom(raw), paths);
              for (const p of paths) record(p, "agy", entry.name);
            } catch {
              /* ignore */
            }
          }
        }
      }
    } catch {
      warnings.push("Failed to scan ~/.gemini/antigravity*");
    }
  }

  // 4. Paseo: ~/.paseo
  const paseoDir = path.join(homeDir, ".paseo");
  if (fs.existsSync(paseoDir)) {
    for (const file of walkBoundedFiles(
      paseoDir,
      (n) => n.endsWith(".json") && !/token|secret|auth/i.test(n),
      { remaining: 100 },
      [],
      0,
    )) {
      const raw = readBoundedText(file);
      if (!raw) continue;
      try {
        const paths = new Set<string>();
        collectJsonPaths(parseJsonStripBom(raw), paths);
        for (const p of paths) record(p, "paseo", "paseo");
      } catch {
        /* ignore */
      }
    }
  }

  const workspaces: DiscoveredWorkspace[] = [];
  for (const [key, item] of found.entries()) {
    const matched = existingByPath.get(key) ?? null;
    const existsOnDisk = (() => {
      try {
        return fs.statSync(item.cwd).isDirectory();
      } catch {
        return false;
      }
    })();
    const state = matched?.projectId
      ? "imported"
      : matched
        ? "registered-unassigned"
        : "new";
    workspaces.push({
      cwd: item.cwd,
      name: folderName(item.cwd),
      sources: [...item.sources].sort(),
      discoveryNotes: [...item.notes].sort(),
      existsOnDisk,
      alreadyRegistered: Boolean(matched),
      registeredWorkspaceId: matched?.id ?? null,
      logicalProjectId: matched?.projectId ?? null,
      state,
    });
  }

  workspaces.sort((a, b) => a.name.localeCompare(b.name) || a.cwd.localeCompare(b.cwd));
  return {
    hostId: options.hostId,
    hostName: options.hostName,
    scannedAt: Date.now(),
    workspaces,
    warnings,
  };
}

export async function discoverHostWorkspaces(
  host: HostRow,
  existingWorkspaces: readonly WorkspaceRow[],
): Promise<DiscoveredWorkspacesResult> {
  if (host.config.kind === "local") {
    return discoverLocalWorkspaces({
      hostId: host.id,
      hostName: host.config.name,
      homePath: host.config.homePath,
      existingWorkspaces,
    });
  }
  if (host.config.kind !== "ssh") {
    return {
      hostId: host.id,
      hostName: host.config.name,
      scannedAt: Date.now(),
      workspaces: [],
      warnings: ["Workspace discovery is supported only for local and SSH hosts"],
    };
  }

  const pyScript = [
    "import json, os, re",
    "home = os.path.expanduser('~')",
    "found = {}",
    "def add(p, src, note):",
    "  if not isinstance(p, str): return",
    "  p = p.strip().rstrip('/')",
    "  if not p or not p.startswith('/') or p in ('/', '/root', '/home') or p == home: return",
    "  if re.match(r'^/(home|Users)/[^/]+$', p): return",
    "  slot = found.setdefault(p, {'sources': set(), 'notes': set()})",
    "  slot['sources'].add(src); slot['notes'].add(note)",
    "def walk_json(obj, src, note, d=0):",
    "  if d > 5 or not obj: return",
    "  if isinstance(obj, list):",
    "    for x in obj: walk_json(x, src, note, d+1)",
    "  elif isinstance(obj, dict):",
    "    for k, v in obj.items():",
    "      if isinstance(v, str) and k.lower() in ('cwd','workspacepath','workspace_path','projectcwd','project_cwd','root','rootpath','folder','path'): add(v, src, note)",
    "      elif isinstance(v, (dict, list)): walk_json(v, src, note, d+1)",
    "cfg = os.path.join(home, '.codex', 'config.toml')",
    "if os.path.isfile(cfg):",
    "  try:",
    "    for ln in open(cfg, 'r', encoding='utf-8', errors='ignore'):",
    "      m = re.match(r'^\\s*\\[projects\\.[\"\']([^\"\']+)[\"\']\\]', ln)",
    "      if m: add(m.group(1), 'codex', 'codex config.toml')",
    "  except Exception: pass",
    "cj = os.path.join(home, '.claude.json')",
    "if os.path.isfile(cj):",
    "  try:",
    "    data = json.load(open(cj, 'r', encoding='utf-8'))",
    "    if isinstance(data.get('projects'), dict):",
    "      for p in data['projects'].keys(): add(p, 'claude', 'claude.json')",
    "  except Exception: pass",
    "gem = os.path.join(home, '.gemini')",
    "if os.path.isdir(gem):",
    "  for en in os.listdir(gem):",
    "    if en.startswith('antigravity'):",
    "      for dp, _, fns in os.walk(os.path.join(gem, en)):",
    "        for fn in fns:",
    "          if fn.endswith('.json') and not re.search(r'oauth|token|cred', fn, re.I):",
    "            try: walk_json(json.load(open(os.path.join(dp, fn))), 'agy', en)",
    "            except Exception: pass",
    "pd = os.path.join(home, '.paseo')",
    "if os.path.isdir(pd):",
    "  for dp, _, fns in os.walk(pd):",
    "    for fn in fns:",
    "      if fn.endswith('.json') and not re.search(r'oauth|token|secret|auth', fn, re.I):",
    "        try: walk_json(json.load(open(os.path.join(dp, fn))), 'paseo', 'paseo')",
    "        except Exception: pass",
    "out = [{'cwd': p, 'sources': sorted(v['sources']), 'notes': sorted(v['notes']), 'exists': os.path.isdir(p)} for p, v in found.items()]",
    "print(json.dumps(out))",
  ].join("\n");
  const encoded = Buffer.from(pyScript, "utf8").toString("base64");
  const remote = await runRemoteAsync(
    host.config,
    ["sh", "-c", `command -v python3 >/dev/null 2>&1 && python3 -c "import base64; exec(base64.b64decode('${encoded}').decode('utf-8'))"`],
    15_000,
    8,
  );
  if (!remote.ok || !remote.stdout.trim()) {
    return {
      hostId: host.id,
      hostName: host.config.name,
      scannedAt: Date.now(),
      workspaces: [],
      warnings: ["SSH workspace discovery returned no results"],
    };
  }
  const existingByPath = new Map(existingWorkspaces.map((ws) => [normalizeCompare(ws.cwd), ws]));
  try {
    const raw = JSON.parse(remote.stdout.trim()) as Array<{
      cwd: string;
      sources: DiscoveredWorkspaceSource[];
      notes: string[];
      exists: boolean;
    }>;
    const workspaces: DiscoveredWorkspace[] = raw.map((item) => {
      const matched = existingByPath.get(normalizeCompare(item.cwd)) ?? null;
      return {
        cwd: item.cwd,
        name: folderName(item.cwd),
        sources: item.sources ?? [],
        discoveryNotes: item.notes ?? [],
        existsOnDisk: Boolean(item.exists),
        alreadyRegistered: Boolean(matched),
        registeredWorkspaceId: matched?.id ?? null,
        logicalProjectId: matched?.projectId ?? null,
        state: matched?.projectId ? "imported" : matched ? "registered-unassigned" : "new",
      };
    });
    workspaces.sort((a, b) => a.name.localeCompare(b.name) || a.cwd.localeCompare(b.cwd));
    return { hostId: host.id, hostName: host.config.name, scannedAt: Date.now(), workspaces, warnings: [] };
  } catch {
    return {
      hostId: host.id,
      hostName: host.config.name,
      scannedAt: Date.now(),
      workspaces: [],
      warnings: ["Failed to parse remote workspace discovery output"],
    };
  }
}

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { env } from "./env.js";

export type StorageAgentId = "codex" | "agy" | "claude" | "paseo" | "sovrel";
export type StoragePathStatus = "observed" | "not_found" | "permission_denied" | "unknown";

export interface StorageScanOverrides {
  homeDir?: string;
  dataDir?: string;
  codexHome?: string;
  claudeHome?: string;
  agyHome?: string;
}

export interface StorageAgentPaths {
  homeDir: string;
  roots: Record<StorageAgentId, string[]>;
  status: Record<StorageAgentId, StoragePathStatus>;
}

function uniq(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of paths) {
    const value = entry.trim();
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

function statusOf(paths: readonly string[]): StoragePathStatus {
  for (const root of paths) {
    try {
      if (!fs.existsSync(root)) continue;
      fs.readdirSync(root);
      return "observed";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "EPERM") return "permission_denied";
    }
  }
  return paths.some((entry) => fs.existsSync(entry)) ? "permission_denied" : "not_found";
}

export function resolveLocalStoragePaths(overrides: StorageScanOverrides = {}): StorageAgentPaths {
  const homeDir = overrides.homeDir ?? os.homedir();
  const codexRoot =
    overrides.codexHome ??
    (process.env.CODEX_HOME?.trim() || path.join(homeDir, ".codex"));
  const claudeRoot =
    overrides.claudeHome ??
    (process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(homeDir, ".claude"));
  const agyCandidates = uniq([
    overrides.agyHome ?? "",
    process.env.CODEX_HUB_AGY_APP_DATA_DIR?.trim() ?? "",
    path.join(homeDir, ".gemini", "antigravity-cli"),
    path.join(homeDir, ".gemini", "antigravity"),
    path.join(homeDir, ".antigravity"),
    path.join(homeDir, ".config", "antigravity"),
  ]);
  const roots: Record<StorageAgentId, string[]> = {
    codex: [codexRoot],
    agy: agyCandidates,
    claude: uniq([claudeRoot, path.join(homeDir, ".config", "claude")]),
    paseo: uniq([path.join(homeDir, ".paseo"), path.join(homeDir, ".config", "paseo")]),
    sovrel: [overrides.dataDir ?? env.dataDir],
  };
  const status = Object.fromEntries(
    (["codex", "agy", "claude", "paseo", "sovrel"] as const).map((agent) => [
      agent,
      statusOf(roots[agent]),
    ]),
  ) as Record<StorageAgentId, StoragePathStatus>;
  return { homeDir, roots, status };
}

export function displayStoragePath(raw: string, homeDir: string): string {
  const normalized = raw.replace(/\\/g, "/");
  const home = homeDir.replace(/\\/g, "/").replace(/\/+$/, "");
  if (home && normalized.toLowerCase().startsWith(home.toLowerCase() + "/")) {
    return `~/${normalized.slice(home.length + 1)}`;
  }
  if (home && normalized.toLowerCase() === home.toLowerCase()) return "~";
  return normalized;
}

export function remoteStorageRootsScript(emitJson = true): string {
  return `
import json, os, pwd, sys

def actual_home():
    try:
        return pwd.getpwuid(os.getuid()).pw_dir
    except Exception:
        return os.path.expanduser("~")

home = actual_home()
candidates = {
  "codex": [os.environ.get("CODEX_HOME") or os.path.join(home, ".codex")],
  "agy": [
    os.environ.get("CODEX_HUB_AGY_APP_DATA_DIR") or "",
    os.path.join(home, ".gemini", "antigravity-cli"),
    os.path.join(home, ".gemini", "antigravity"),
    os.path.join(home, ".antigravity"),
    os.path.join(home, ".config", "antigravity"),
  ],
  "claude": [
    os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(home, ".claude"),
    os.path.join(home, ".config", "claude"),
  ],
  "paseo": [os.path.join(home, ".paseo"), os.path.join(home, ".config", "paseo")],
  "sovrel": [os.environ.get("CODEX_HUB_DATA") or os.path.join(home, ".codex-hub")],
}
roots = {}
status = {}
for agent, values in candidates.items():
    seen = []
    for value in values:
        value = (value or "").strip()
        if value and value not in seen:
            seen.append(value)
    roots[agent] = seen
    state = "not_found"
    for value in seen:
        if os.path.exists(value):
            state = "observed"
            try:
                os.listdir(value)
            except PermissionError:
                state = "permission_denied"
            break
    status[agent] = state

def display(value):
    return "~" + value[len(home):] if value.startswith(home + os.sep) else value

${emitJson ? `print(json.dumps({
  "home": home,
  "roots": roots,
  "status": status,
  "display": {k: [display(v) for v in vs] for k, vs in roots.items()},
}))` : ""}
`;
}

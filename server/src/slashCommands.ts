import fs from "node:fs";
import path from "node:path";

import type { ProviderId } from "./contracts.js";
import type { HostConfig, HostRow } from "./db.js";
import { isPathWithinRoot, readBoundedFile, resolveHomeDir } from "./mcpSkills/fsFence.js";
import { listMcpServers } from "./mcpSkills/mcpConfig.js";
import { listSkills, parseSkillFrontmatter } from "./mcpSkills/skillsManager.js";
import { acpSessionFor } from "./providers/acp.js";
import { createSwrReadCache } from "./readCache.js";
import { runRemoteAsync, type RemoteAsyncResult } from "./rpc/host-remote-exec.js";

const slashDiscoveryCache = createSwrReadCache<{
  skills: DiscoveredSkillEntry[];
  mcpServers: DiscoveredMcpEntry[];
  warnings: string[];
}>({
  id: "slashDiscovery",
  maxEntries: 64,
  freshTtlMs: 20_000,
  staleTtlMs: 120_000,
});

export type SlashCommandSource = "builtin" | "acp" | "skill" | "mcp";

export interface SlashCommandItem {
  id: string;
  name: string;
  label: string;
  description: string;
  source: SlashCommandSource;
  provider: ProviderId | "all";
  insertText: string;
  argumentHint?: string | null;
  scope?: "global" | "project" | "session" | null;
}

export interface DiscoveredSkillEntry {
  id: string;
  name: string;
  description: string;
  source: string;
  scope: string;
}

export interface DiscoveredMcpEntry {
  name: string;
  source: string;
  transport: string;
  enabled: boolean;
}

export interface HostSlashCommandsResponse {
  hostId: string;
  provider: ProviderId;
  commands: SlashCommandItem[];
  skills: DiscoveredSkillEntry[];
  mcpServers: DiscoveredMcpEntry[];
  warnings: string[];
}

export type SlashRemoteRunnerFn = (
  config: HostConfig,
  command: string[],
  timeoutMs?: number,
  connectTimeoutSeconds?: number,
) => Promise<RemoteAsyncResult>;

interface BuiltinSeed {
  name: string;
  description: string;
  argumentHint?: string;
}

export const BUILTIN_SLASH_COMMANDS: Readonly<Record<ProviderId, readonly BuiltinSeed[]>> = {
  codex: [
    { name: "btw", description: "Ask a read-only ephemeral side question without polluting this session", argumentHint: "<question>" },
    { name: "compact", description: "Summarize history to free context window" },
    { name: "clear", description: "Clear current conversation draft/context" },
    { name: "review", description: "Review working tree changes or commit", argumentHint: "[target]" },
    { name: "plan", description: "Switch into structured step-by-step planning" },
    { name: "status", description: "Inspect active session status and limits" },
    { name: "diff", description: "Inspect workspace Git diff summary" },
    { name: "model", description: "Inspect or switch active model", argumentHint: "<model>" },
    { name: "init", description: "Generate repository instructions (AGENTS.md)" },
  ],
  "claude-code": [
    { name: "btw", description: "Ask a read-only ephemeral side question without polluting this session", argumentHint: "<question>" },
    { name: "compact", description: "Compact conversation history", argumentHint: "[instructions]" },
    { name: "clear", description: "Reset conversation history" },
    { name: "review", description: "Review pull request or working changes" },
    { name: "cost", description: "Show token & cost usage summary" },
    { name: "doctor", description: "Diagnose Claude Code environment health" },
    { name: "init", description: "Initialize CLAUDE.md project guide" },
    { name: "memory", description: "Inspect or edit project memory instructions" },
    { name: "model", description: "Inspect or change active Claude model", argumentHint: "<model>" },
    { name: "status", description: "Show Claude Code session & auth status" },
  ],
  agy: [
    { name: "btw", description: "Ask a read-only ephemeral side question without polluting this session", argumentHint: "<question>" },
    { name: "plan", description: "Turn on careful step-by-step planning" },
    { name: "boost", description: "Deep multi-perspective thinking & verification" },
    { name: "compact", description: "Compact and summarize context window" },
    { name: "grill-me", description: "Interactive design & trade-off alignment interview" },
    { name: "learn", description: "Persist corrections into reusable workflow behavior" },
    { name: "teamwork", description: "Coordinate autonomous multi-agent workflow" },
    { name: "schedule", description: "Set a recurring schedule or one-shot timer" },
    { name: "swarm", description: "Coordinate swarm workers across tasks" },
  ],
};

const MAX_COMMAND_BYTES = 16 * 1024;
const MAX_LOCAL_FILES = 120;

const SSH_SLASH_DISCOVERY_SCRIPT = `
import json, os, re, sys

cwd = sys.argv[1] if len(sys.argv) > 1 else ""
home = os.path.expanduser("~")
skills = []
seen_skills = set()

def extract_meta(text, fallback_name):
    name = fallback_name
    desc = ""
    lines = text.replace("\\r\\n", "\\n").split("\\n")
    body_start = 0
    if lines and lines[0].strip() == "---":
        for i in range(1, min(len(lines), 40)):
            if lines[i].strip() == "---":
                body_start = i + 1
                break
            m = re.match(r"^\\s*(name|description)\\s*:\\s*(.+?)\\s*$", lines[i], re.I)
            if m:
                val = m.group(2).strip().strip('"').strip("'")
                if m.group(1).lower() == "name" and val:
                    name = val[:120]
                elif m.group(1).lower() == "description" and val and not desc:
                    desc = val[:240]
    if not desc:
        for line in lines[body_start:body_start+12]:
            clean = line.strip().lstrip("#").strip()
            if clean:
                desc = clean[:240]
                break
    return name, desc

def scan_skills(root, scope, source):
    if not root or not os.path.isdir(root):
        return
    try:
        entries = sorted(os.listdir(root))[:120]
    except OSError:
        return
    for entry in entries:
        if entry.startswith("."):
            continue
        sdir = os.path.join(root, entry)
        sfile = os.path.join(sdir, "SKILL.md")
        if not os.path.isdir(sdir) or os.path.exists(os.path.join(sdir, ".sovrel-disabled")):
            continue
        if not os.path.isfile(sfile):
            continue
        try:
            with open(sfile, "r", encoding="utf-8", errors="replace") as fh:
                content = fh.read(16384)
        except OSError:
            continue
        nm, desc = extract_meta(content, entry)
        key = (entry.lower(), scope)
        if key in seen_skills:
            continue
        seen_skills.add(key)
        skills.append({"id": entry, "name": nm, "description": desc, "source": source, "scope": scope})

def scan_claude_commands(root, scope):
    if not root or not os.path.isdir(root):
        return
    try:
        entries = sorted(os.listdir(root))[:120]
    except OSError:
        return
    for entry in entries:
        if not entry.endswith(".md") or entry.startswith("."):
            continue
        fpath = os.path.join(root, entry)
        if not os.path.isfile(fpath):
            continue
        cmd_id = entry[:-3]
        try:
            with open(fpath, "r", encoding="utf-8", errors="replace") as fh:
                content = fh.read(16384)
        except OSError:
            continue
        nm, desc = extract_meta(content, cmd_id)
        key = (cmd_id.lower(), scope)
        if key in seen_skills:
            continue
        seen_skills.add(key)
        skills.append({"id": cmd_id, "name": nm, "description": desc or "Claude custom slash command", "source": "claude", "scope": scope})

scan_skills(os.path.join(home, ".codex", "skills"), "global", "codex")
scan_skills(os.path.join(home, ".agents", "skills"), "global", "agents")
scan_skills(os.path.join(home, ".claude", "skills"), "global", "claude")
scan_skills(os.path.join(home, ".gemini", "config", "skills"), "global", "agy")
scan_skills(os.path.join(home, ".gemini", "antigravity-cli", "builtin", "skills"), "global", "agy")
scan_claude_commands(os.path.join(home, ".claude", "commands"), "global")
if cwd and os.path.isdir(cwd):
    scan_skills(os.path.join(cwd, ".agents", "skills"), "project", "agents")
    scan_skills(os.path.join(cwd, ".claude", "skills"), "project", "claude")
    scan_claude_commands(os.path.join(cwd, ".claude", "commands"), "project")

mcp_servers = []
codex_toml = os.path.join(home, ".codex", "config.toml")
if os.path.isfile(codex_toml):
    try:
        with open(codex_toml, "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                m = re.match(r"^\\s*\\[mcp_servers\\.([^\\]]+)\\]", line)
                if m:
                    srv = m.group(1).strip().strip('"').strip("'")
                    mcp_servers.append({"name": srv, "source": "codex", "transport": "stdio", "enabled": True})
    except OSError:
        pass

claude_json = os.path.join(home, ".claude.json")
if os.path.isfile(claude_json):
    try:
        with open(claude_json, "r", encoding="utf-8", errors="replace") as fh:
            doc = json.load(fh)
        raw_mcp = doc.get("mcpServers") if isinstance(doc, dict) else None
        if isinstance(raw_mcp, dict):
            for name, cfg in raw_mcp.items():
                if not isinstance(cfg, dict) or cfg.get("disabled") is True:
                    continue
                transport = "http" if cfg.get("url") else "stdio"
                mcp_servers.append({"name": str(name), "source": "claude", "transport": transport, "enabled": True})
    except Exception:
        pass

print(json.dumps({"skills": skills, "mcpServers": mcp_servers}))
`.trim();

function effectiveSkillsHome(): string {
  const override = process.env.CODEX_HUB_SKILLS_HOME?.trim();
  return override ? path.resolve(override) : resolveHomeDir();
}

function summarizeMarkdownCommand(content: string, fallbackName: string): {
  name: string;
  description: string;
} {
  const parsed = parseSkillFrontmatter(content);
  let desc = parsed.description?.trim() || "";
  if (!desc && parsed.preview) {
    for (const line of parsed.preview.split(/\r?\n/)) {
      const cleaned = line.trim().replace(/^#+\s*/, "").trim();
      if (cleaned) {
        desc = cleaned.slice(0, 240);
        break;
      }
    }
  }
  return {
    name: parsed.name?.trim() || fallbackName,
    description: desc || "Custom slash command",
  };
}

function scanLocalClaudeCommandFiles(
  commandsDir: string,
  scope: "global" | "project",
): DiscoveredSkillEntry[] {
  let realRoot: string;
  try {
    const stat = fs.lstatSync(commandsDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return [];
    realRoot = fs.realpathSync(commandsDir);
  } catch {
    return [];
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(commandsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const out: DiscoveredSkillEntry[] = [];
  for (const entry of entries) {
    if (out.length >= MAX_LOCAL_FILES) break;
    if (!entry.name.endsWith(".md") || entry.name.startsWith(".")) continue;
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    const full = path.join(commandsDir, entry.name);
    try {
      const realFile = fs.realpathSync(full);
      if (!isPathWithinRoot(realRoot, realFile)) continue;
      const bounded = readBoundedFile(realFile, MAX_COMMAND_BYTES);
      if (!bounded) continue;
      const id = entry.name.slice(0, -3);
      if (!id) continue;
      const meta = summarizeMarkdownCommand(bounded.content, id);
      out.push({
        id,
        name: meta.name,
        description: meta.description,
        source: "claude",
        scope,
      });
    } catch {
      continue;
    }
  }
  return out;
}

function scanLocalSkillDirReadOnly(
  rootDir: string,
  scope: "global" | "project",
  source: string,
  allowedRoots: readonly string[],
): DiscoveredSkillEntry[] {
  let realRoot: string;
  try {
    if (!fs.statSync(rootDir).isDirectory()) return [];
    realRoot = fs.realpathSync(rootDir);
  } catch {
    return [];
  }
  const safeBases = [...allowedRoots, realRoot];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: DiscoveredSkillEntry[] = [];
  for (const entry of entries) {
    if (out.length >= MAX_LOCAL_FILES) break;
    if (entry.name.startsWith(".")) continue;
    const skillDir = path.join(rootDir, entry.name);
    const skillFile = path.join(skillDir, "SKILL.md");
    try {
      if (!fs.statSync(skillDir).isDirectory()) continue;
      if (fs.existsSync(path.join(skillDir, ".sovrel-disabled"))) continue;
      const realFile = fs.realpathSync(skillFile);
      if (!safeBases.some((base) => isPathWithinRoot(base, realFile))) continue;
      const bounded = readBoundedFile(realFile, MAX_COMMAND_BYTES);
      if (!bounded) continue;
      const meta = summarizeMarkdownCommand(bounded.content, entry.name);
      out.push({ id: entry.name, name: meta.name, description: meta.description, source, scope });
    } catch {
      continue;
    }
  }
  return out;
}

function collectLocalDiscovery(
  userId: string,
  cwd: string | null,
): {
  skills: DiscoveredSkillEntry[];
  mcpServers: DiscoveredMcpEntry[];
  warnings: string[];
} {
  const warnings: string[] = [];
  const skills: DiscoveredSkillEntry[] = [];
  const seenSkillKeys = new Set<string>();
  const addSkill = (item: DiscoveredSkillEntry) => {
    const key = `${item.scope}:${item.id.toLowerCase()}`;
    if (seenSkillKeys.has(key)) return;
    seenSkillKeys.add(key);
    skills.push(item);
  };

  try {
    const list = cwd
      ? (() => {
          try {
            return listSkills(userId, { workspacePath: cwd });
          } catch {
            return listSkills(userId, {});
          }
        })()
      : listSkills(userId, {});
    for (const s of list.skills) {
      if (!s.enabled) continue;
      addSkill({
        id: s.id,
        name: s.name,
        description: s.description || s.preview || s.sourceLabel,
        source: s.source,
        scope: s.scope,
      });
    }
    warnings.push(...list.warnings);
  } catch (error) {
    warnings.push(error instanceof Error ? error.message : "Failed to list local skills");
  }

  const home = effectiveSkillsHome();
  let homeReal = home;
  try { homeReal = fs.realpathSync(home); } catch { /* keep home */ }
  const globalAllowed = [home, homeReal];
  for (const [dir, src] of [
    [path.join(home, ".claude", "skills"), "claude"],
    [path.join(home, ".agents", "skills"), "agents"],
    [path.join(home, ".codex", "skills"), "codex"],
    [path.join(home, ".gemini", "config", "skills"), "agy"],
    [path.join(home, ".gemini", "antigravity", "skills"), "agy"],
    [path.join(home, ".gemini", "antigravity-cli", "builtin", "skills"), "agy"],
  ] as const) {
    for (const item of scanLocalSkillDirReadOnly(dir, "global", src, globalAllowed)) {
      addSkill(item);
    }
  }
  for (const item of scanLocalClaudeCommandFiles(path.join(home, ".claude", "commands"), "global")) {
    addSkill(item);
  }
  if (cwd) {
    let cwdReal = cwd;
    try { cwdReal = fs.realpathSync(cwd); } catch { /* keep cwd */ }
    const projAllowed = [home, homeReal, cwd, cwdReal];
    for (const item of scanLocalClaudeCommandFiles(path.join(cwd, ".claude", "commands"), "project")) {
      addSkill(item);
    }
    for (const item of scanLocalSkillDirReadOnly(path.join(cwd, ".agents", "skills"), "project", "agents", projAllowed)) {
      addSkill(item);
    }
    for (const item of scanLocalSkillDirReadOnly(path.join(cwd, ".claude", "skills"), "project", "claude", projAllowed)) {
      addSkill(item);
    }
    for (const item of scanLocalSkillDirReadOnly(path.join(cwd, ".gemini", "skills"), "project", "agy", projAllowed)) {
      addSkill(item);
    }
  }

  const mcpServers: DiscoveredMcpEntry[] = [];
  try {
    const mcp = listMcpServers();
    for (const server of mcp.servers) {
      if (!server.enabled) continue;
      mcpServers.push({
        name: server.name,
        source: server.source,
        transport: server.transport,
        enabled: true,
      });
    }
  } catch (error) {
    warnings.push(error instanceof Error ? error.message : "Failed to list MCP servers");
  }

  return { skills, mcpServers, warnings };
}

async function collectRemoteSshDiscovery(
  config: HostConfig,
  cwd: string | null,
  runner: SlashRemoteRunnerFn,
): Promise<{
  skills: DiscoveredSkillEntry[];
  mcpServers: DiscoveredMcpEntry[];
  warnings: string[];
}> {
  const result = await runner(
    config,
    ["python3", "-c", SSH_SLASH_DISCOVERY_SCRIPT, cwd ?? ""],
    6_000,
    8,
  );
  if (!result.ok) {
    return {
      skills: [],
      mcpServers: [],
      warnings: [result.stderr.trim() || "SSH slash-command discovery unavailable"],
    };
  }
  try {
    const parsed = JSON.parse(result.stdout || "{}") as {
      skills?: DiscoveredSkillEntry[];
      mcpServers?: DiscoveredMcpEntry[];
    };
    return {
      skills: Array.isArray(parsed.skills) ? parsed.skills : [],
      mcpServers: Array.isArray(parsed.mcpServers) ? parsed.mcpServers : [],
      warnings: [],
    };
  } catch {
    return {
      skills: [],
      mcpServers: [],
      warnings: ["Malformed SSH slash discovery response"],
    };
  }
}

export interface CollectSlashCommandsOptions {
  userId: string;
  host: HostRow;
  provider: ProviderId;
  sessionId?: string | null;
  cwd?: string | null;
  runRemoteFn?: SlashRemoteRunnerFn;
}

export async function collectHostSlashCommands(
  options: CollectSlashCommandsOptions,
): Promise<HostSlashCommandsResponse> {
  const { userId, host, provider, sessionId, runRemoteFn } = options;
  const cwd = options.cwd?.trim() || null;

  const loadDiscovery = async () =>
    host.config.kind === "local"
      ? collectLocalDiscovery(userId, cwd)
      : host.config.kind === "ssh"
        ? await collectRemoteSshDiscovery(host.config, cwd, runRemoteFn ?? runRemoteAsync)
        : { skills: [], mcpServers: [], warnings: [] };
  const discovery = runRemoteFn
    ? await loadDiscovery()
    : await slashDiscoveryCache.read(`${userId}:${host.id}:${cwd ?? ""}`, loadDiscovery);

  const commands: SlashCommandItem[] = [];
  const seen = new Set<string>();
  const addCommand = (item: SlashCommandItem) => {
    const key = item.name.trim().toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    commands.push(item);
  };

  // 1. Live AGY ACP availableCommands (highest priority when active)
  if (provider === "agy" && sessionId?.trim()) {
    const raw = sessionId.trim();
    const cid = raw.startsWith("agy:") ? raw.slice(4) : raw;
    const acp = acpSessionFor(userId, host.id, cid);
    for (const cmd of acp?.availableCommands ?? []) {
      const cleanName = cmd.name.replace(/^\/+/, "").trim();
      if (!cleanName) continue;
      addCommand({
        id: `acp:${cleanName}`,
        name: cleanName,
        label: `/${cleanName}`,
        description: cmd.description?.trim() || "AGY command",
        source: "acp",
        provider: "agy",
        insertText: `/${cleanName} `,
        argumentHint: cmd.hint ?? null,
        scope: "session",
      });
    }
  }

  // 2. Discovered local/remote skills and .claude/commands
  for (const skill of discovery.skills) {
    const cleanName = skill.id.replace(/^\/+/, "").trim();
    if (!cleanName) continue;
    addCommand({
      id: `skill:${skill.scope}:${cleanName}`,
      name: cleanName,
      label: `/${cleanName}`,
      description: skill.description || skill.name,
      source: "skill",
      provider: "all",
      insertText: `/${cleanName} `,
      argumentHint: null,
      scope: skill.scope === "project" ? "project" : "global",
    });
  }

  // 3. Provider built-in commands
  for (const builtin of BUILTIN_SLASH_COMMANDS[provider] ?? []) {
    addCommand({
      id: `builtin:${provider}:${builtin.name}`,
      name: builtin.name,
      label: `/${builtin.name}`,
      description: builtin.description,
      source: "builtin",
      provider,
      insertText: `/${builtin.name} `,
      argumentHint: builtin.argumentHint ?? null,
      scope: null,
    });
  }

  // 4. Enabled MCP server slash shortcuts
  for (const srv of discovery.mcpServers) {
    const cleanName = `mcp:${srv.name.trim()}`;
    addCommand({
      id: `mcp:${srv.source}:${srv.name}`,
      name: cleanName,
      label: `/${cleanName}`,
      description: `Use ${srv.name} (${srv.transport} · ${srv.source})`,
      source: "mcp",
      provider: "all",
      insertText: `/${cleanName} `,
      argumentHint: "<prompt>",
      scope: "global",
    });
  }

  return {
    hostId: host.id,
    provider,
    commands,
    skills: discovery.skills,
    mcpServers: discovery.mcpServers,
    warnings: discovery.warnings,
  };
}

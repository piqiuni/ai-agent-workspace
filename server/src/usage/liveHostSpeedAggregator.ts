import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listHosts, type HostConfig, type HostRow } from "../db/hosts.js";
import { observedConnectionFor } from "../hub.js";
import { sshArgs } from "../rpc/ssh.js";
import { wrapRemoteShellCommand } from "../rpc/remotePathBootstrap.js";
import {
  buildPowerShellStdinSshRawCommand,
  buildWindowsPythonStdinPayload,
  getCachedSshShellPlatform,
  looksLikeWindowsShellFailure,
  setCachedSshShellPlatform,
} from "../rpc/windowsSsh.js";
import { isHostOnlineForAutoVerify } from "../workspaceAutoVerify.js";
import { resolveLocalAgyBrainDir } from "./collectorAgy.js";
import { resolveLocalCodexHome } from "./collectorCodex.js";
import { buildCondaPathPrefix, buildRemoteSpeedTailScript, CONDA_PATH_ENTRIES } from "./liveHostSpeedTailScript.js";
import { recordSpeedEvent } from "./speedTracker.js";
import type { UsageProviderId } from "./types.js";

export { buildCondaPathPrefix, buildRemoteSpeedTailScript, CONDA_PATH_ENTRIES };

const POLL_INTERVAL_MS = 2_000;
const DISCOVERY_INTERVAL_MS = 20_000;
export const ACTIVE_MTIME_WINDOW_MS = 180_000;
export const OPEN_TURN_ACTIVE_MS = 180_000;
const ACTIVE_SESSION_MS = 15_000;
export const MAX_TAIL_READ_BYTES = 64 * 1024;
const MAX_DISCOVERY_DIRS = 4_096;
export const STOP_GRACE_MS = 60_000;
const REST_GRACE_MS = 15_000;
const SSH_RETRY_BACKOFF_MS = 15_000;
const MAX_STDOUT_CARRY_BYTES = 64 * 1024;
const MAX_CURSOR_AGE_MS = 5 * 60_000;
const UUID_SUFFIX_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const SAFE_LOCK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/;

export function buildRemotePythonStdinCommand(_config: HostConfig, args: string[] = []): string {
  const pyExec = "sh -c 'if command -v python3 >/dev/null 2>&1; then exec python3 -u - \"$@\"; else exec python -u - \"$@\"; fi'";
  const cmd = args.length > 0 ? `${pyExec} _ ${args.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(" ")}` : pyExec;
  return wrapRemoteShellCommand(`${buildCondaPathPrefix()} ${cmd}`);
}

/** Command + stdin payload for the remote tail process (POSIX sh vs Windows PowerShell/python). */
export function buildRemoteTailLaunch(config: HostConfig): { command: string; stdin: string } {
  if (config.kind === "ssh" && getCachedSshShellPlatform(config) === "win32") {
    return {
      command: buildPowerShellStdinSshRawCommand(),
      stdin: buildWindowsPythonStdinPayload(buildRemoteSpeedTailScript(config)),
    };
  }
  return { command: buildRemotePythonStdinCommand(config), stdin: buildRemoteSpeedTailScript(config) };
}

interface LocalTailCursor {
  filePath: string; userId: string; hostId: string; hostName: string;
  offset: number; mtimeMs: number; lastActivityAt: number;
  sessionId: string; model: string | null; provider: UsageProviderId;
  active: boolean; inOpenTurn: boolean; turnStartedAt: number | null;
  baselineSeeded: boolean; lastCumOut: number | null; lastCumTot: number | null; estimatedPendingOut: number;
}
interface DiscoveredLocalFile { provider: UsageProviderId; filePath: string; sessionId: string; size: number; mtimeMs: number; }
interface RemoteTailEntry { key: string; userId: string; host: HostRow; child: ChildProcess | null; carry: string; retryAfter: number; stopped: boolean; }

const asRec = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const nInt = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
const isoMs = (v: unknown): number | null => {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return Math.round(v < 1e12 ? v * 1000 : v);
  if (typeof v !== "string" || !v.trim()) return null;
  const ms = Date.parse(v.trim());
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : null;
};
const vModel = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return !s || ["unknown", "null", "none"].includes(s.toLowerCase()) ? null : s.slice(0, 128);
};
const OPEN_STATUS_SET = new Set(["active", "running", "pending", "in_progress"]);

function codexModelFromRecord(rec: Record<string, unknown>, pl: Record<string, unknown>): string | null {
  const bi = asRec(pl.base_instructions); const st = asRec(pl.state); const cl = asRec(pl.collaboration_mode);
  return vModel(pl.model ?? pl.model_name ?? pl.model_slug) ?? vModel(asRec(bi?.provenance)?.model) ??
    vModel(asRec(st?.collaboration_mode)?.model) ?? vModel(cl?.model ?? asRec(cl?.settings)?.model) ??
    vModel(asRec(pl.info)?.model ?? rec.model);
}

function codexResponseItemChars(pl: Record<string, unknown>): number {
  const pt = String(pl.type ?? "");
  if (pt === "agent_message" || (pt === "message" && pl.role === "assistant")) {
    const direct = pl.text ?? pl.message ?? pl.delta;
    if (typeof direct === "string") return direct.length;
    if (typeof pl.content === "string") return pl.content.length;
    if (Array.isArray(pl.content)) return pl.content.reduce((sum: number, item) => { const r = asRec(item); return sum + (typeof r?.text === "string" ? r.text.length : typeof r?.output_text === "string" ? r.output_text.length : 0); }, 0);
    return 0;
  }
  if (pt === "reasoning") {
    let total = typeof pl.text === "string" ? pl.text.length : typeof pl.delta === "string" ? pl.delta.length : 0;
    for (const k of ["summary", "content"] as const) {
      const val = pl[k];
      if (typeof val === "string") total += val.length;
      else if (Array.isArray(val)) total += val.reduce((sum: number, item) => sum + (typeof asRec(item)?.text === "string" ? (asRec(item)!.text as string).length : 0), 0);
    }
    return total;
  }
  if (pt === "function_call" || pt === "custom_tool_call") {
    const arg = pl.arguments ?? pl.input;
    if (typeof arg === "string") return arg.length;
    if (arg !== undefined && arg !== null) try { return JSON.stringify(arg).length; } catch { return 0; }
  }
  return 0;
}

export interface ParsedTailResult {
  sessionId: string; model: string | null; cumOut: number | null; cumTot: number | null;
  turnOut: number | null; turnTot: number | null; deltaOut: number; deltaTot: number;
  sawTokenCount: boolean; pendingEstOut: number; estTotalOut: number;
  turnStartedAt: number | null; firstOutputAt: number | null; lastOutputAt: number | null;
  turnEndedAt: number | null; sawTurnStart: boolean; sawTurnEnd: boolean;
  inOpenTurn: boolean; hasOpenTurn: boolean;
}

export function parseTailLines(
  provider: UsageProviderId, lines: string[], curSid: string, curModel: string | null,
  curInOpenTurn = false, curTurnStartedAt: number | null = null,
): ParsedTailResult {
  let sessionId = curSid; let model = curModel; let cumOut: number | null = null; let cumTot: number | null = null;
  let turnOut: number | null = null; let turnTot: number | null = null; let deltaOut = 0; let deltaTot = 0;
  let sawTokenCount = false; let pendingEstOut = 0; let estTotalOut = 0;
  let turnStartedAt: number | null = curTurnStartedAt; let firstOutputAt: number | null = null;
  let lastOutputAt: number | null = null; let turnEndedAt: number | null = null;
  let sawTurnStart = false; let sawTurnEnd = false; let inOpenTurn = curInOpenTurn;
  const byMsg = new Map<string, [number, number]>();
  const markOutTs = (ts: number | null) => { if (ts === null) return; if (firstOutputAt === null) firstOutputAt = ts; lastOutputAt = lastOutputAt === null ? ts : Math.max(lastOutputAt, ts); };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (!line || line[0] !== "{") continue;
    let rec: Record<string, unknown>;
    try { const parsed = JSON.parse(line); if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue; rec = parsed as Record<string, unknown>; } catch { continue; }
    let ts = provider === "agy" ? isoMs(rec.created_at ?? rec.timestamp) : isoMs(rec.timestamp);
    if (provider === "codex") {
      const pl = asRec(rec.payload) ?? {}; ts = ts ?? isoMs(pl.timestamp);
      const rt = String(rec.type ?? ""); const pt = String(pl.type ?? "");
      model = codexModelFromRecord(rec, pl) ?? model;
      if ((rt === "session_meta" || pt === "session_meta") && typeof pl.id === "string" && pl.id.trim()) sessionId = pl.id.trim();
      if (pt === "task_started" || pt === "turn_started" || rt === "task_started" || rt === "turn_started") {
        turnStartedAt = ts ?? turnStartedAt; turnEndedAt = null; firstOutputAt = null; lastOutputAt = null;
        pendingEstOut = 0; estTotalOut = 0; sawTurnStart = true; sawTurnEnd = false; inOpenTurn = true;
      } else if (pt === "task_complete" || pt === "turn_aborted" || pt === "turn_completed" || rt === "task_complete") {
        turnEndedAt = ts ?? turnEndedAt; sawTurnEnd = true; inOpenTurn = false;
      } else if (rt === "response_item") {
        const chars = codexResponseItemChars(pl);
        if (chars > 0) { const est = Math.max(1, Math.ceil(chars / 4)); pendingEstOut += est; estTotalOut += est; markOutTs(ts); }
      }
      if (pt === "token_count" || pt === "token_usage_record" || rt === "token_usage_record") {
        const isRec = rt === "token_usage_record" || pt === "token_usage_record"; const info = asRec(pl.info);
        const cu = isRec ? asRec(pl.thread_token_usage) : asRec(info?.total_token_usage) ?? asRec(pl.thread_token_usage);
        const tu = asRec(info?.last_token_usage) ?? asRec(pl.turn_token_usage) ?? asRec(pl.usage);
        if (cu) { cumOut = nInt(cu.output_tokens) ?? cumOut; cumTot = nInt(cu.total_tokens) ?? cumTot; }
        if (tu) { turnOut = nInt(tu.output_tokens) ?? turnOut; turnTot = nInt(tu.total_tokens) ?? turnTot; }
        if (cu || tu) { sawTokenCount = true; pendingEstOut = 0; markOutTs(ts); }
      }
    } else if (provider === "claude-code") {
      const msg = asRec(rec.message) ?? {}; model = vModel(msg.model ?? rec.model) ?? model;
      const rt = String(rec.type ?? "").toLowerCase(); const role = String(msg.role ?? "").toLowerCase();
      const sr = String(msg.stop_reason ?? rec.stop_reason ?? "").toLowerCase();
      const hasToolUse = Array.isArray(msg.content) && msg.content.some((b) => asRec(b)?.type === "tool_use");
      if (rt === "result") { inOpenTurn = false; sawTurnEnd = true; turnEndedAt = ts ?? turnEndedAt; }
      else if (rt === "user" || rt === "progress") {
        inOpenTurn = true; sawTurnStart = true; sawTurnEnd = false;
        if (rt === "user" && rec.isMeta !== true && ts !== null) { turnStartedAt = ts; turnEndedAt = null; firstOutputAt = null; lastOutputAt = null; }
      } else if (rt === "assistant" || role === "assistant") {
        if (!hasToolUse && (sr === "end_turn" || sr === "stop_sequence")) { inOpenTurn = false; sawTurnEnd = true; turnEndedAt = ts ?? turnEndedAt; }
        else { inOpenTurn = true; sawTurnStart = true; sawTurnEnd = false; }
      }
      const u = asRec(msg.usage);
      if (u) {
        const outTok = nInt(u.output_tokens) ?? 0;
        const totTok = (nInt(u.input_tokens) ?? 0) + (nInt(u.cache_read_input_tokens) ?? 0) + (nInt(u.cache_creation_input_tokens) ?? 0) + outTok;
        byMsg.set(String(msg.id ?? rec.requestId ?? `l:${i}`), [outTok, totTok]);
        if (outTok > 0) markOutTs(ts);
      }
    } else {
      model = vModel(rec.model ?? rec.model_name) ?? model;
      const stLow = String(rec.status ?? "").toLowerCase(); const rtype = String(rec.type ?? "").toUpperCase(); const src = String(rec.source ?? "").toUpperCase();
      if (OPEN_STATUS_SET.has(stLow) || rtype === "USER_INPUT") {
        inOpenTurn = true; sawTurnStart = true; sawTurnEnd = false;
        if (rtype === "USER_INPUT" && ts !== null) { turnStartedAt = ts; turnEndedAt = null; firstOutputAt = null; lastOutputAt = null; }
      } else if (rtype === "PLANNER_RESPONSE") {
        const hasTcs = Array.isArray(rec.tool_calls) && rec.tool_calls.length > 0;
        const txt = typeof rec.content === "string" ? rec.content : typeof rec.text === "string" ? rec.text : typeof rec.response === "string" ? rec.response : "";
        if (hasTcs || !txt.trim()) { inOpenTurn = true; sawTurnStart = true; sawTurnEnd = false; }
        else if (stLow === "done") { inOpenTurn = false; sawTurnEnd = true; turnEndedAt = ts ?? turnEndedAt; }
      } else if (rtype === "GENERIC" && (!src || src === "MODEL" || src === "TOOL" || src === "ASSISTANT")) {
        inOpenTurn = true; sawTurnStart = true; sawTurnEnd = false;
      } else if (rtype === "ERROR_MESSAGE") { inOpenTurn = false; sawTurnEnd = true; turnEndedAt = ts ?? turnEndedAt; }
      const outTok = nInt(rec.output_tokens ?? rec.outputTokens) ?? 0; const inTok = nInt(rec.input_tokens ?? rec.inputTokens) ?? 0;
      const crTok = nInt(rec.cache_read_tokens ?? rec.cached_input_tokens) ?? 0; const totTok = nInt(rec.total_tokens ?? rec.totalTokens) ?? 0;
      deltaOut += outTok; deltaTot += Math.max(totTok, inTok + crTok + outTok);
      if (outTok > 0) markOutTs(ts);
    }
  }
  if (provider === "claude-code") for (const [o, t] of byMsg.values()) { deltaOut += o; deltaTot += t; }
  return { sessionId, model, cumOut, cumTot, turnOut, turnTot, deltaOut, deltaTot, sawTokenCount, pendingEstOut, estTotalOut, turnStartedAt, firstOutputAt, lastOutputAt, turnEndedAt, sawTurnStart, sawTurnEnd, inOpenTurn, hasOpenTurn: inOpenTurn };
}

function reconcileCodexCursor(cursor: LocalTailCursor, parsed: ParsedTailResult): { deltaOut: number; deltaTot: number } {
  if (parsed.sawTurnStart && !parsed.sawTokenCount) cursor.estimatedPendingOut = 0;
  if (!parsed.sawTokenCount) { cursor.estimatedPendingOut += parsed.estTotalOut; return { deltaOut: parsed.estTotalOut, deltaTot: parsed.estTotalOut }; }
  const authOut = cursor.baselineSeeded && parsed.cumOut !== null && cursor.lastCumOut !== null ? Math.max(0, parsed.cumOut - cursor.lastCumOut) : (parsed.turnOut ?? 0);
  const authTot = cursor.baselineSeeded && parsed.cumTot !== null && cursor.lastCumTot !== null ? Math.max(authOut, parsed.cumTot - cursor.lastCumTot) : Math.max(authOut, parsed.turnTot ?? 0);
  const remOut = Math.max(0, authOut - cursor.estimatedPendingOut); const remTot = Math.max(remOut, authTot - cursor.estimatedPendingOut);
  cursor.estimatedPendingOut = parsed.pendingEstOut;
  if (parsed.cumOut !== null) { cursor.lastCumOut = parsed.cumOut; cursor.baselineSeeded = true; }
  if (parsed.cumTot !== null) cursor.lastCumTot = parsed.cumTot;
  return { deltaOut: remOut + parsed.pendingEstOut, deltaTot: remTot + parsed.pendingEstOut };
}

function readTailLines(filePath: string, start: number, end: number): string[] {
  const length = Math.min(MAX_TAIL_READ_BYTES, Math.max(0, end - start));
  if (length <= 0) return [];
  const actualStart = Math.max(start, end - length);
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, actualStart);
    if (bytesRead <= 0) return [];
    const lines = buf.subarray(0, bytesRead).toString("utf8").split(/\r?\n/);
    if (actualStart > start && lines.length > 0) lines.shift();
    return lines;
  } finally { fs.closeSync(fd); }
}

const expandHome = (rawPath: string): string =>
  rawPath === "~" ? os.homedir() : rawPath.startsWith("~/") || rawPath.startsWith("~\\") ? path.join(os.homedir(), rawPath.slice(2)) : rawPath;

function scanLocalAgyPresenceLocks(
  agyBrain: string,
  presenceOverride?: string,
  nowMs = Date.now(),
): Set<string> {
  const locks = new Set<string>();
  const dir = presenceOverride ?? path.join(path.dirname(path.resolve(agyBrain)), "presence");
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.toLowerCase().endsWith(".lock")) continue;
      const cid = entry.name.slice(0, -5);
      if (!SAFE_LOCK_ID_RE.test(cid) || cid.includes("..")) continue;
      try {
        const st = fs.lstatSync(path.join(dir, entry.name));
        if (st.isSymbolicLink() || !st.isFile()) continue;
        // 0-byte orphaned presence/*.lock files linger after AGY exits; only treat them as active if recently touched.
        if (st.size === 0 && st.mtimeMs < nowMs - OPEN_TURN_ACTIVE_MS) continue;
        if (st.size > 4096) continue;
        locks.add(cid);
      } catch { continue; }
    }
  } catch { /* absent */ }
  return locks;
}

function discoverLocalRecentFiles(host: HostRow, cutoffMs: number, lockedConvs: ReadonlySet<string>, agyBrainOverride?: string): DiscoveredLocalFile[] {
  const results: DiscoveredLocalFile[] = [];
  const codexHome = resolveLocalCodexHome(host.config.codexHome);
  const claudeHome = expandHome(host.config.claudeHome?.trim() || "~/.claude");
  const agyBrain = agyBrainOverride ?? resolveLocalAgyBrainDir();

  const walkCodex = (dir: string, depth: number): void => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    const subdirs: string[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) subdirs.push(full);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".jsonl")) {
        try {
          const st = fs.lstatSync(full);
          if (!st.isSymbolicLink() && st.isFile() && st.mtimeMs >= cutoffMs) {
            const m = entry.name.match(UUID_SUFFIX_RE);
            results.push({ provider: "codex", filePath: full, sessionId: m?.[1] ?? entry.name.slice(0, -6), size: st.size, mtimeMs: Math.round(st.mtimeMs) });
          }
        } catch { continue; }
      }
    }
    subdirs.sort((a, b) => path.basename(b).localeCompare(path.basename(a)));
    for (const sub of subdirs.slice(0, 6)) walkCodex(sub, depth + 1);
  };
  for (const root of ["sessions", "archived_sessions", "archived"]) walkCodex(path.join(codexHome, root), 0);

  const claudeRoot = path.basename(claudeHome).toLowerCase() === "projects" ? claudeHome : path.join(claudeHome, "projects");
  try {
    for (const proj of fs.readdirSync(claudeRoot, { withFileTypes: true }).slice(0, MAX_DISCOVERY_DIRS)) {
      if (proj.isSymbolicLink() || !proj.isDirectory()) continue;
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(path.join(claudeRoot, proj.name), { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        if (entry.isFile() && entry.name.toLowerCase().endsWith(".jsonl")) {
          const full = path.join(claudeRoot, proj.name, entry.name);
          try {
            const st = fs.lstatSync(full);
            if (!st.isSymbolicLink() && st.isFile() && st.mtimeMs >= cutoffMs) results.push({ provider: "claude-code", filePath: full, sessionId: `claude:${entry.name.slice(0, -6)}`, size: st.size, mtimeMs: Math.round(st.mtimeMs) });
          } catch { continue; }
        } else if (entry.isDirectory()) {
          const subDir = path.join(claudeRoot, proj.name, entry.name, "subagents");
          try {
            if (fs.lstatSync(subDir).isSymbolicLink()) continue;
            for (const sf of fs.readdirSync(subDir, { withFileTypes: true })) {
              if (sf.isSymbolicLink() || !sf.isFile() || !sf.name.toLowerCase().endsWith(".jsonl")) continue;
              const full = path.join(subDir, sf.name);
              try {
                const st = fs.lstatSync(full);
                if (!st.isSymbolicLink() && st.isFile() && st.mtimeMs >= cutoffMs) results.push({ provider: "claude-code", filePath: full, sessionId: `claude:${entry.name}:sub:${sf.name.slice(0, -6)}`, size: st.size, mtimeMs: Math.round(st.mtimeMs) });
              } catch { continue; }
            }
          } catch { continue; }
        }
      }
    }
  } catch { /* absent */ }

  try {
    for (const conv of fs.readdirSync(agyBrain, { withFileTypes: true }).slice(0, MAX_DISCOVERY_DIRS)) {
      if (conv.isSymbolicLink() || !conv.isDirectory()) continue;
      const isLocked = lockedConvs.has(conv.name);
      for (const name of ["transcript_full.jsonl", "transcript.jsonl"]) {
        const full = path.join(agyBrain, conv.name, ".system_generated", "logs", name);
        try {
          const st = fs.lstatSync(full);
          if (!st.isSymbolicLink() && st.isFile() && st.size > 0 && (st.mtimeMs >= cutoffMs || isLocked)) {
            results.push({ provider: "agy", filePath: full, sessionId: `agy:${conv.name}`, size: st.size, mtimeMs: Math.round(st.mtimeMs) });
            break;
          }
        } catch { continue; }
      }
    }
  } catch { /* absent */ }
  return results;
}

export interface LiveHostSpeedAggregatorDeps {
  listHosts?: (userId: string) => HostRow[];
  isHostOnline?: (userId: string, hostId: string) => boolean;
  spawnSsh?: (command: string, args: string[]) => ChildProcess;
  agyBrainDir?: string;
  agyPresenceDir?: string;
  now?: () => number;
  pollIntervalMs?: number;
  discoveryIntervalMs?: number;
  stopDelayMs?: number;
  restGraceMs?: number;
}

export interface LiveHostSpeedAggregator {
  acquireStream(userId: string): () => void;
  touchRest(userId: string): void;
  pollNow(): void;
  stopAll(): void;
  getState(): { running: boolean; streamCount: number; activeUsers: number; remoteProcessCount: number };
}

export function defaultIsHostOnline(userId: string, host: HostRow): boolean {
  if (host.config.enabled === false) return false;
  if (host.config.kind === "local") return true;
  if (host.config.kind !== "ssh") return false;
  try {
    const status = observedConnectionFor(userId, host.id)?.state.status;
    if (status === "offline" || status === "auth-required") return false;
    if (isHostOnlineForAutoVerify(userId, host)) return true;
    // Allow enabled SSH hosts to run the remote Python tail even without an open Hub Codex RPC HostConnection.
    return true;
  } catch {
    return true;
  }
}

export function createLiveHostSpeedAggregator(deps: LiveHostSpeedAggregatorDeps = {}): LiveHostSpeedAggregator {
  const listHostsFn = deps.listHosts ?? listHosts;
  const isHostOnlineFn = deps.isHostOnline;
  const spawnSshFn = deps.spawnSsh ?? ((cmd: string, args: string[]) => spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }));
  const nowFn = deps.now ?? Date.now;
  const pollIntervalMs = deps.pollIntervalMs ?? POLL_INTERVAL_MS;
  const discoveryIntervalMs = Math.max(0, deps.discoveryIntervalMs ?? DISCOVERY_INTERVAL_MS);
  const stopDelayMs = deps.stopDelayMs ?? STOP_GRACE_MS;
  const restGraceMs = deps.restGraceMs ?? REST_GRACE_MS;

  const streamCounts = new Map<string, number>();
  const restUntilByUser = new Map<string, number>();
  const localCursors = new Map<string, LocalTailCursor>();
  const lastDiscoveryByHost = new Map<string, number>();
  const lockSynthActive = new Map<string, { userId: string; hostId: string; hostName: string; convId: string; lastEmittedAt: number }>();
  const remoteTails = new Map<string, RemoteTailEntry>();
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let stopTimer: ReturnType<typeof setTimeout> | null = null;
  let restTimer: ReturnType<typeof setTimeout> | null = null;

  const getActiveUserIds = (now: number): string[] => {
    const users = new Set<string>();
    for (const [uid, count] of streamCounts.entries()) if (count > 0) users.add(uid);
    for (const [uid, until] of restUntilByUser.entries()) {
      if (until > now) users.add(uid); else restUntilByUser.delete(uid);
    }
    return [...users];
  };

  const killRemoteEntry = (entry: RemoteTailEntry): void => {
    entry.stopped = true;
    const child = entry.child; entry.child = null;
    if (!child) return;
    try { child.kill("SIGTERM"); } catch { /* exited */ }
    const force = setTimeout(() => { try { if (child.exitCode === null) child.kill("SIGKILL"); } catch { /* exited */ } }, 1_000);
    force.unref?.();
  };

  const stopAll = (): void => {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; }
    if (restTimer) { clearTimeout(restTimer); restTimer = null; }
    for (const entry of remoteTails.values()) killRemoteEntry(entry);
    remoteTails.clear();
  };

  const clearStopTimer = (): void => { if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; } };
  const scheduleStopIfIdle = (): void => {
    if (getActiveUserIds(nowFn()).length > 0 || stopTimer || !pollTimer) return;
    stopTimer = setTimeout(() => { stopTimer = null; if (getActiveUserIds(nowFn()).length === 0) stopAll(); }, stopDelayMs);
    stopTimer.unref?.();
  };

  const scheduleRestCheck = (): void => {
    if (restTimer) clearTimeout(restTimer);
    const now = nowFn(); let maxWait = 0;
    for (const until of restUntilByUser.values()) if (until > now) maxWait = Math.max(maxWait, until - now);
    if (maxWait <= 0) { restTimer = null; scheduleStopIfIdle(); return; }
    restTimer = setTimeout(() => { restTimer = null; getActiveUserIds(nowFn()); scheduleStopIfIdle(); }, maxWait + 50);
    restTimer.unref?.();
  };

  const ensureRemoteTail = (userId: string, host: HostRow, now: number): void => {
    const key = `${userId}:${host.id}`; const existing = remoteTails.get(key);
    if (existing) { existing.host = host; if (existing.child || now < existing.retryAfter) return; }
    const entry: RemoteTailEntry = existing ?? { key, userId, host, child: null, carry: "", retryAfter: 0, stopped: false };
    entry.stopped = false; entry.carry = ""; remoteTails.set(key, entry);
    launchRemoteTail(entry, host, now, true);
  };

  const launchRemoteTail = (entry: RemoteTailEntry, host: HostRow, now: number, allowFallback: boolean): void => {
    let child: ChildProcess;
    const platformKnown = getCachedSshShellPlatform(host.config) !== null;
    let stderrTail = ""; let gotStdout = false; let fellBack = false;
    const launch = buildRemoteTailLaunch(host.config);
    try { child = spawnSshFn("ssh", [...sshArgs(host.config, 10), launch.command]); }
    catch { entry.retryAfter = now + SSH_RETRY_BACKOFF_MS; return; }
    entry.child = child;
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderrTail = (stderrTail + (typeof chunk === "string" ? chunk : chunk.toString("utf8"))).slice(-8_192);
    });
    child.stdout?.on("data", (chunk: Buffer | string) => {
      gotStdout = true;
      if (entry.stopped) return;
      entry.carry += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (entry.carry.length > MAX_STDOUT_CARRY_BYTES) entry.carry = entry.carry.slice(-MAX_STDOUT_CARRY_BYTES);
      let nl = entry.carry.indexOf("\n");
      while (nl >= 0) {
        const line = entry.carry.slice(0, nl).trim(); entry.carry = entry.carry.slice(nl + 1);
        if (line && line[0] === "{") {
          try {
            const obj = JSON.parse(line) as Record<string, unknown>;
            const provider = obj.provider === "codex" || obj.provider === "claude-code" || obj.provider === "agy" ? obj.provider : null;
            const sessionId = typeof obj.sessionId === "string" ? obj.sessionId.trim() : "";
            if (provider && sessionId) {
              recordSpeedEvent({
                userId: entry.userId, hostId: entry.host.id, hostName: entry.host.config.name, provider, sessionId,
                model: vModel(obj.model), deltaOutputTokens: nInt(obj.deltaOutputTokens) ?? undefined,
                deltaTotalTokens: nInt(obj.deltaTotalTokens) ?? undefined,
                cumulativeOutputTokens: nInt(obj.cumulativeOutputTokens), cumulativeTotalTokens: nInt(obj.cumulativeTotalTokens),
                seedBaseline: obj.seedBaseline === true, active: typeof obj.active === "boolean" ? obj.active : undefined,
                inOpenTurn: typeof obj.inOpenTurn === "boolean" ? obj.inOpenTurn : undefined,
                turnStartedAt: nInt(obj.turnStartedAt), firstOutputAt: nInt(obj.firstOutputAt),
                lastOutputAt: nInt(obj.lastOutputAt), turnEndedAt: nInt(obj.turnEndedAt),
                timestamp: nInt(obj.timestamp) ?? nowFn(),
              });
            }
          } catch { /* ignore malformed NDJSON */ }
        }
        nl = entry.carry.indexOf("\n");
      }
    });
    child.once("error", () => { if (entry.child === child) entry.child = null; entry.retryAfter = nowFn() + SSH_RETRY_BACKOFF_MS; });
    child.once("close", (code: number | null) => {
      if (entry.child === child) entry.child = null;
      if (entry.stopped) return;
      if (
        allowFallback && !platformKnown && !gotStdout && !fellBack && code !== 0 &&
        looksLikeWindowsShellFailure({ ok: false, stdout: "", stderr: stderrTail, code, timedOut: false })
      ) {
        fellBack = true;
        setCachedSshShellPlatform(host.config, "win32");
        entry.carry = "";
        launchRemoteTail(entry, host, nowFn(), false);
        return;
      }
      entry.retryAfter = nowFn() + SSH_RETRY_BACKOFF_MS;
    });
    try { child.stdin?.end(launch.stdin, "utf8"); } catch { /* exited */ }
  };

  const processLocalFile = (userId: string, host: HostRow, file: DiscoveredLocalFile, now: number, isLocked: boolean): void => {
    const key = `${userId}:${host.id}:${file.filePath}`; const prev = localCursors.get(key); const recentActive = file.mtimeMs >= now - ACTIVE_SESSION_MS;
    if (!prev || file.size < prev.offset) {
      const parsed = parseTailLines(file.provider, readTailLines(file.filePath, 0, file.size), file.sessionId, null, false, null);
      const inOpen = parsed.inOpenTurn || isLocked;
      const seedActive = isLocked ? true : parsed.inOpenTurn ? file.mtimeMs >= now - OPEN_TURN_ACTIVE_MS : (parsed.sawTurnEnd ? false : recentActive);
      recordSpeedEvent({ userId, hostId: host.id, hostName: host.config.name, provider: file.provider, sessionId: parsed.sessionId, model: parsed.model, ...(file.provider === "codex" ? { cumulativeOutputTokens: parsed.cumOut, cumulativeTotalTokens: parsed.cumTot } : {}), seedBaseline: true, active: seedActive, inOpenTurn: inOpen, turnStartedAt: parsed.turnStartedAt, turnEndedAt: parsed.turnEndedAt, timestamp: now });
      localCursors.set(key, { filePath: file.filePath, userId, hostId: host.id, hostName: host.config.name, offset: file.size, mtimeMs: file.mtimeMs, lastActivityAt: seedActive ? now : file.mtimeMs, sessionId: parsed.sessionId, model: parsed.model, provider: file.provider, active: seedActive, inOpenTurn: inOpen, turnStartedAt: parsed.turnStartedAt, baselineSeeded: parsed.cumOut !== null, lastCumOut: parsed.cumOut, lastCumTot: parsed.cumTot, estimatedPendingOut: 0 });
    } else if (file.size > prev.offset) {
      const parsed = parseTailLines(file.provider, readTailLines(file.filePath, prev.offset, file.size), prev.sessionId, prev.model, prev.inOpenTurn, prev.turnStartedAt);
      const inOpen = parsed.inOpenTurn || isLocked;
      const nextActive = inOpen || !parsed.sawTurnEnd;
      const deltas = file.provider === "codex" ? reconcileCodexCursor(prev, parsed) : { deltaOut: parsed.deltaOut, deltaTot: parsed.deltaTot };
      recordSpeedEvent({ userId, hostId: host.id, hostName: host.config.name, provider: file.provider, sessionId: parsed.sessionId, model: parsed.model, deltaOutputTokens: deltas.deltaOut, deltaTotalTokens: deltas.deltaTot, active: nextActive, inOpenTurn: inOpen, turnStartedAt: parsed.turnStartedAt, firstOutputAt: parsed.firstOutputAt, lastOutputAt: parsed.lastOutputAt, turnEndedAt: parsed.turnEndedAt, timestamp: now });
      prev.sessionId = parsed.sessionId; prev.model = parsed.model; prev.offset = file.size; prev.mtimeMs = Math.max(prev.mtimeMs, file.mtimeMs); prev.lastActivityAt = now; prev.active = nextActive; prev.inOpenTurn = inOpen; prev.turnStartedAt = parsed.turnStartedAt;
    } else if (isLocked && !prev.active) {
      prev.active = true; prev.inOpenTurn = true; prev.lastActivityAt = now;
      recordSpeedEvent({ userId, hostId: host.id, hostName: host.config.name, provider: prev.provider, sessionId: prev.sessionId, model: prev.model, active: true, inOpenTurn: true, timestamp: now });
    } else if (prev.active && !isLocked && Math.max(file.mtimeMs, prev.lastActivityAt) < now - (prev.inOpenTurn ? OPEN_TURN_ACTIVE_MS : ACTIVE_SESSION_MS)) {
      prev.active = false; prev.inOpenTurn = false;
      recordSpeedEvent({ userId, hostId: host.id, hostName: host.config.name, provider: prev.provider, sessionId: prev.sessionId, model: prev.model, active: false, inOpenTurn: false, timestamp: now });
    }
  };

  const pollLocalHost = (userId: string, host: HostRow, now: number, seenKeys: Set<string>): void => {
    const agyBrain = deps.agyBrainDir ?? resolveLocalAgyBrainDir();
    const lockedConvs = scanLocalAgyPresenceLocks(agyBrain, deps.agyPresenceDir, now);
    const activeAgyFromFiles = new Set<string>();
    const hostKey = `${userId}:${host.id}`;
    const lastDiscoveredAt = lastDiscoveryByHost.get(hostKey);
    const shouldDiscover =
      lastDiscoveredAt === undefined || now - lastDiscoveredAt >= discoveryIntervalMs;
    if (shouldDiscover) {
      lastDiscoveryByHost.set(hostKey, now);
      for (const file of discoverLocalRecentFiles(host, now - ACTIVE_MTIME_WINDOW_MS, lockedConvs, deps.agyBrainDir)) {
        const key = `${userId}:${host.id}:${file.filePath}`;
        const isLocked = file.provider === "agy" && file.sessionId.startsWith("agy:") && lockedConvs.has(file.sessionId.slice(4));
        seenKeys.add(key); processLocalFile(userId, host, file, now, isLocked);
        if (isLocked) activeAgyFromFiles.add(file.sessionId.slice(4));
      }
    } else if (lockedConvs.size > 0) {
      // Directly stat locked AGY conversations without scanning the whole brain dir.
      for (const convId of lockedConvs) {
        const alreadyTracked = [...localCursors.values()].some(
          (cursor) =>
            cursor.userId === userId &&
            cursor.hostId === host.id &&
            cursor.provider === "agy" &&
            cursor.sessionId === `agy:${convId}`,
        );
        if (alreadyTracked) continue;
        for (const name of ["transcript_full.jsonl", "transcript.jsonl"]) {
          const full = path.join(agyBrain, convId, ".system_generated", "logs", name);
          try {
            const st = fs.lstatSync(full);
            if (!st.isSymbolicLink() && st.isFile() && st.size > 0) {
              const key = `${userId}:${host.id}:${full}`;
              seenKeys.add(key);
              processLocalFile(
                userId,
                host,
                { provider: "agy", filePath: full, sessionId: `agy:${convId}`, size: st.size, mtimeMs: Math.round(st.mtimeMs) },
                now,
                true,
              );
              activeAgyFromFiles.add(convId);
              break;
            }
          } catch { continue; }
        }
      }
    }
    const deactivate = (key: string, cursor: LocalTailCursor) => {
      if (cursor.active) {
        cursor.active = false; cursor.inOpenTurn = false;
        recordSpeedEvent({ userId, hostId: host.id, hostName: host.config.name, provider: cursor.provider, sessionId: cursor.sessionId, model: cursor.model, active: false, inOpenTurn: false, timestamp: now });
      }
      localCursors.delete(key);
    };
    for (const [key, cursor] of localCursors.entries()) {
      if (cursor.userId !== userId || cursor.hostId !== host.id || seenKeys.has(key)) continue;
      const isLocked = cursor.provider === "agy" && cursor.sessionId.startsWith("agy:") && lockedConvs.has(cursor.sessionId.slice(4));
      if (!isLocked && now - Math.max(cursor.mtimeMs, cursor.lastActivityAt) > MAX_CURSOR_AGE_MS) continue;
      try {
        const st = fs.lstatSync(cursor.filePath);
        if (st.isSymbolicLink() || !st.isFile()) { deactivate(key, cursor); continue; }
        seenKeys.add(key);
        processLocalFile(userId, host, { provider: cursor.provider, filePath: cursor.filePath, sessionId: cursor.sessionId, size: st.size, mtimeMs: Math.round(st.mtimeMs) }, now, isLocked);
        if (isLocked) activeAgyFromFiles.add(cursor.sessionId.slice(4));
      } catch { deactivate(key, cursor); }
    }
    const prefix = `${userId}:${host.id}:`;
    for (const convId of lockedConvs) {
      if (activeAgyFromFiles.has(convId)) continue;
      const lk = `${prefix}${convId}`;
      const existing = lockSynthActive.get(lk);
      if (!existing || now - existing.lastEmittedAt >= 20_000) {
        lockSynthActive.set(lk, { userId, hostId: host.id, hostName: host.config.name, convId, lastEmittedAt: now });
        recordSpeedEvent({ userId, hostId: host.id, hostName: host.config.name, provider: "agy", sessionId: `agy:${convId}`, active: true, inOpenTurn: true, timestamp: now });
      }
    }
    for (const [lk, meta] of lockSynthActive.entries()) {
      if (!lk.startsWith(prefix)) continue;
      if (!lockedConvs.has(meta.convId) || activeAgyFromFiles.has(meta.convId)) {
        lockSynthActive.delete(lk);
        if (!lockedConvs.has(meta.convId) && !activeAgyFromFiles.has(meta.convId)) {
          recordSpeedEvent({ userId: meta.userId, hostId: meta.hostId, hostName: meta.hostName, provider: "agy", sessionId: `agy:${meta.convId}`, active: false, inOpenTurn: false, timestamp: now });
        }
      }
    }
  };

  const pollNow = (): void => {
    const now = nowFn(); const activeUsers = getActiveUserIds(now);
    if (activeUsers.length === 0) { scheduleStopIfIdle(); return; }
    clearStopTimer();
    const seenLocalKeys = new Set<string>(); const activeRemoteKeys = new Set<string>();
    for (const userId of activeUsers) {
      let hosts: HostRow[];
      try { hosts = listHostsFn(userId); } catch { continue; }
      for (const host of hosts) {
        if (host.config.enabled === false) continue;
        if (host.config.kind === "local") pollLocalHost(userId, host, now, seenLocalKeys);
        else if (host.config.kind === "ssh" && (isHostOnlineFn ? isHostOnlineFn(userId, host.id) : defaultIsHostOnline(userId, host))) {
          activeRemoteKeys.add(`${userId}:${host.id}`); ensureRemoteTail(userId, host, now);
        }
      }
    }
    for (const [key, cursor] of localCursors.entries()) if (!seenLocalKeys.has(key) && now - Math.max(cursor.mtimeMs, cursor.lastActivityAt) > MAX_CURSOR_AGE_MS) localCursors.delete(key);
    for (const [key, entry] of remoteTails.entries()) if (!activeRemoteKeys.has(key)) { killRemoteEntry(entry); remoteTails.delete(key); }
  };

  const ensureRunning = (): void => {
    clearStopTimer();
    if (!pollTimer) {
      const kickoff = setTimeout(() => { if (pollTimer) pollNow(); }, 0);
      kickoff.unref?.();
      pollTimer = setInterval(pollNow, pollIntervalMs);
      pollTimer.unref?.();
    }
  };

  return {
    acquireStream(userId: string): () => void {
      if (!userId) return () => undefined;
      streamCounts.set(userId, (streamCounts.get(userId) ?? 0) + 1);
      ensureRunning();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const next = Math.max(0, (streamCounts.get(userId) ?? 1) - 1);
        if (next === 0) streamCounts.delete(userId); else streamCounts.set(userId, next);
        scheduleStopIfIdle();
      };
    },
    touchRest(userId: string): void {
      if (!userId) return;
      restUntilByUser.set(userId, nowFn() + restGraceMs);
      ensureRunning(); scheduleRestCheck();
    },
    pollNow, stopAll,
    getState() {
      let streamCount = 0;
      for (const c of streamCounts.values()) streamCount += c;
      return { running: pollTimer !== null, streamCount, activeUsers: getActiveUserIds(nowFn()).length, remoteProcessCount: [...remoteTails.values()].filter((e) => e.child !== null).length };
    },
  };
}

const defaultAggregator = createLiveHostSpeedAggregator();
export const acquireSpeedAggregatorStream = (userId: string): (() => void) => defaultAggregator.acquireStream(userId);
export const touchSpeedAggregatorRest = (userId: string): void => defaultAggregator.touchRest(userId);
export const closeAllLiveHostSpeedAggregators = (): void => defaultAggregator.stopAll();

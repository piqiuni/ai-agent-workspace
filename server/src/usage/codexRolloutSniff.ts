import fs from "node:fs";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseCodexRateLimits } from "../rollout.js";
import type { CodexRateLimitWindow, CodexRateLimitsSnapshot } from "../sessions.js";

const DEFAULT_MAX_FILES = 25;
const DEFAULT_MAX_TAIL_BYTES = 256 * 1024;
const MAX_WALK_DEPTH = 4;
const DEFAULT_MAX_WALK_ENTRIES = 2000;
const DEFAULT_YIELD_EVERY = 48;
const DEFAULT_TIMEOUT_MS = 1_200;
const STAT_CONCURRENCY = 16;

export interface CodexRolloutSniffOptions {
  codexHome?: string;
  maxFiles?: number;
  maxTailBytes?: number;
  now?: number;
  timeoutMs?: number;
  maxWalkEntries?: number;
  yieldEvery?: number;
  signal?: AbortSignal;
}

export interface CodexRolloutSniffDetails {
  snapshot: CodexRateLimitsSnapshot | null;
  sawNullLimits: boolean;
  timedOut: boolean;
  entriesScanned: number;
  filesInspected: number;
}

function expandHome(rawPath: string): string {
  if (rawPath === "~") return os.homedir();
  return rawPath.startsWith("~/") || rawPath.startsWith("~\\")
    ? path.join(os.homedir(), rawPath.slice(2))
    : rawPath;
}

function recordOf(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function parseTsMs(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) {
    return v < 100_000_000_000 ? Math.round(v * 1000) : Math.round(v);
  }
  if (typeof v !== "string" || !v.trim()) return null;
  const parsed = Date.parse(v);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
}

function normalizeWin(
  win: CodexRateLimitWindow | null,
  defaultMins: number,
): CodexRateLimitWindow | null {
  if (!win || (win.usedPercent === null && win.windowMinutes === null && win.resetsAt === null)) {
    return null;
  }
  return {
    usedPercent: win.usedPercent,
    windowMinutes: win.windowMinutes ?? (win.usedPercent !== null ? defaultMins : null),
    resetsAt: win.resetsAt,
  };
}

function normalizeSnap(s: CodexRateLimitsSnapshot): CodexRateLimitsSnapshot {
  return {
    ...s,
    primary: normalizeWin(s.primary, 300),
    secondary: normalizeWin(s.secondary, 10080),
  };
}

function hasQuotaWindows(s: CodexRateLimitsSnapshot | null): boolean {
  return Boolean(s && (s.primary?.usedPercent != null || s.secondary?.usedPercent != null));
}

function isRolloutFile(name: string): boolean {
  return name.startsWith("rollout-") && name.endsWith(".jsonl");
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function walkCodexRolloutsSync(
  rootDir: string,
  maxWalkEntries: number,
): { files: Array<{ filePath: string; mtimeMs: number }>; entriesScanned: number } {
  const files: Array<{ filePath: string; mtimeMs: number }> = [];
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  let entriesScanned = 0;
  while (stack.length > 0 && entriesScanned < maxWalkEntries) {
    const current = stack.pop()!;
    if (current.depth > MAX_WALK_DEPTH) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entriesScanned >= maxWalkEntries) break;
      entriesScanned += 1;
      const fullPath = path.join(current.dir, entry.name);
      if (entry.isDirectory()) {
        stack.push({ dir: fullPath, depth: current.depth + 1 });
      } else if (entry.isFile() && isRolloutFile(entry.name)) {
        try {
          files.push({ filePath: fullPath, mtimeMs: fs.statSync(fullPath).mtimeMs });
        } catch {
          /* skip files that disappear during the scan */
        }
      }
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { files, entriesScanned };
}

async function walkCodexRolloutsAsync(
  rootDir: string,
  options: { maxWalkEntries: number; yieldEvery: number; signal: AbortSignal },
): Promise<{ files: Array<{ filePath: string; mtimeMs: number }>; entriesScanned: number }> {
  const candidates: string[] = [];
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  let entriesScanned = 0;
  while (stack.length > 0 && entriesScanned < options.maxWalkEntries && !options.signal.aborted) {
    const current = stack.pop()!;
    if (current.depth > MAX_WALK_DEPTH) continue;
    let handle: fs.Dir | null = null;
    try {
      handle = await fsp.opendir(current.dir);
      for await (const entry of handle) {
        if (options.signal.aborted || entriesScanned >= options.maxWalkEntries) break;
        entriesScanned += 1;
        const fullPath = path.join(current.dir, entry.name);
        if (entry.isDirectory()) {
          stack.push({ dir: fullPath, depth: current.depth + 1 });
        } else if (entry.isFile() && isRolloutFile(entry.name)) {
          candidates.push(fullPath);
        }
        if (entriesScanned % options.yieldEvery === 0) {
          await yieldToEventLoop();
          if (options.signal.aborted) break;
        }
      }
    } catch {
      /* unreadable directories are skipped */
    } finally {
      if (handle) await handle.close().catch(() => undefined);
    }
    await yieldToEventLoop();
  }

  const files: Array<{ filePath: string; mtimeMs: number }> = [];
  for (let index = 0; index < candidates.length; index += STAT_CONCURRENCY) {
    if (options.signal.aborted) break;
    const chunk = candidates.slice(index, index + STAT_CONCURRENCY);
    const stats = await Promise.all(
      chunk.map(async (filePath) => {
        if (options.signal.aborted) return null;
        try {
          const stat = await fsp.stat(filePath);
          return { filePath, mtimeMs: stat.mtimeMs };
        } catch {
          return null;
        }
      }),
    );
    for (const stat of stats) if (stat) files.push(stat);
    await yieldToEventLoop();
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { files, entriesScanned };
}

function readTailLinesSync(filePath: string, maxTailBytes: number): string[] {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const size = fs.fstatSync(fd).size;
    if (size <= 0) return [];
    const bytesToRead = Math.min(size, maxTailBytes);
    const startOffset = Math.max(0, size - bytesToRead);
    const buf = Buffer.allocUnsafe(bytesToRead);
    const read = fs.readSync(fd, buf, 0, bytesToRead, startOffset);
    const lines = buf.subarray(0, read).toString("utf8").split(/\r?\n/);
    if (startOffset > 0 && lines.length > 0) lines.shift();
    return lines;
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore close failures */
      }
    }
  }
}

async function readTailLinesAsync(
  filePath: string,
  maxTailBytes: number,
  signal: AbortSignal,
): Promise<string[]> {
  if (signal.aborted) return [];
  let handle: fsp.FileHandle | null = null;
  try {
    handle = await fsp.open(filePath, "r");
    if (signal.aborted) return [];
    const stat = await handle.stat();
    if (stat.size <= 0) return [];
    const bytesToRead = Math.min(stat.size, maxTailBytes);
    const startOffset = Math.max(0, stat.size - bytesToRead);
    const buf = Buffer.allocUnsafe(bytesToRead);
    const read = await handle.read(buf, 0, bytesToRead, startOffset);
    if (signal.aborted) return [];
    const lines = buf.subarray(0, read.bytesRead).toString("utf8").split(/\r?\n/);
    if (startOffset > 0 && lines.length > 0) lines.shift();
    return lines;
  } catch {
    return [];
  } finally {
    if (handle) await handle.close().catch(() => undefined);
  }
}

function linesHaveNullRateLimits(lines: readonly string[]): boolean {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim();
    if (!line || line[0] !== "{" || !line.includes("rate_limits")) continue;
    let record: Record<string, unknown> | null = null;
    try {
      record = recordOf(JSON.parse(line));
    } catch {
      continue;
    }
    if (!record) continue;
    const payload = recordOf(record.payload);
    if (
      payload &&
      Object.prototype.hasOwnProperty.call(payload, "rate_limits") &&
      payload.rate_limits === null
    ) {
      return true;
    }
    if (
      Object.prototype.hasOwnProperty.call(record, "rate_limits") &&
      record.rate_limits === null
    ) {
      return true;
    }
    const rawLimits = recordOf(payload?.rate_limits ?? record.rate_limits);
    if (rawLimits && rawLimits.primary === null && rawLimits.secondary === null) return true;
  }
  return false;
}

export function extractLatestRateLimitsFromLines(
  lines: readonly string[],
  fallbackSampledAt: number,
): CodexRateLimitsSnapshot | null {
  let fallbackMeta: CodexRateLimitsSnapshot | null = null;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim();
    if (!line || line[0] !== "{" || !line.includes("rate_limits")) continue;
    let record: Record<string, unknown> | null = null;
    try {
      record = recordOf(JSON.parse(line));
    } catch {
      continue;
    }
    if (!record) continue;
    const payload = recordOf(record.payload);
    const rawLimits = payload?.rate_limits ?? record.rate_limits;
    if (!rawLimits) continue;
    const sampledAt =
      parseTsMs(record.timestamp) ?? parseTsMs(payload?.timestamp) ?? fallbackSampledAt;
    const parsedLimits = parseCodexRateLimits(rawLimits, sampledAt);
    if (!parsedLimits) continue;
    const normalized = normalizeSnap(parsedLimits);
    if (hasQuotaWindows(normalized)) return normalized;
    if (!fallbackMeta) fallbackMeta = normalized;
  }
  return fallbackMeta;
}

function resolveCodexSessionsDir(codexHome?: string): string {
  const home = expandHome(
    codexHome?.trim() || process.env.CODEX_HOME?.trim() || "~/.codex",
  );
  return path.join(home, "sessions");
}

export function sniffCodexRolloutDetails(
  options: CodexRolloutSniffOptions = {},
): CodexRolloutSniffDetails {
  const maxWalkEntries = Math.max(
    1,
    options.maxWalkEntries ?? DEFAULT_MAX_WALK_ENTRIES,
  );
  const walked = walkCodexRolloutsSync(
    resolveCodexSessionsDir(options.codexHome),
    maxWalkEntries,
  );
  if (walked.files.length === 0) {
    return {
      snapshot: null,
      sawNullLimits: false,
      timedOut: false,
      entriesScanned: walked.entriesScanned,
      filesInspected: 0,
    };
  }
  const limit = Math.max(1, options.maxFiles ?? DEFAULT_MAX_FILES);
  const tailBytes = Math.max(4096, options.maxTailBytes ?? DEFAULT_MAX_TAIL_BYTES);
  let fallbackMeta: CodexRateLimitsSnapshot | null = null;
  let sawNullLimits = false;
  let filesInspected = 0;
  for (const file of walked.files.slice(0, limit)) {
    filesInspected += 1;
    const lines = readTailLinesSync(file.filePath, tailBytes);
    const found = extractLatestRateLimitsFromLines(lines, Math.round(file.mtimeMs));
    if (found && hasQuotaWindows(found)) {
      return {
        snapshot: found,
        sawNullLimits: false,
        timedOut: false,
        entriesScanned: walked.entriesScanned,
        filesInspected,
      };
    }
    if (linesHaveNullRateLimits(lines)) sawNullLimits = true;
    if (found && !fallbackMeta) fallbackMeta = found;
  }
  return {
    snapshot: fallbackMeta,
    sawNullLimits,
    timedOut: false,
    entriesScanned: walked.entriesScanned,
    filesInspected,
  };
}

export async function sniffCodexRolloutDetailsAsync(
  options: CodexRolloutSniffOptions = {},
): Promise<CodexRolloutSniffDetails> {
  const maxWalkEntries = Math.max(
    1,
    options.maxWalkEntries ?? DEFAULT_MAX_WALK_ENTRIES,
  );
  const yieldEvery = Math.max(1, options.yieldEvery ?? DEFAULT_YIELD_EVERY);
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  let entriesScanned = 0;
  let filesInspected = 0;
  let sawNullLimits = false;
  let fallbackMeta: CodexRateLimitsSnapshot | null = null;
  try {
    const walked = await walkCodexRolloutsAsync(
      resolveCodexSessionsDir(options.codexHome),
      { maxWalkEntries, yieldEvery, signal: controller.signal },
    );
    entriesScanned = walked.entriesScanned;
    if (walked.files.length === 0) {
      return {
        snapshot: null,
        sawNullLimits: false,
        timedOut,
        entriesScanned,
        filesInspected,
      };
    }
    const limit = Math.max(1, options.maxFiles ?? DEFAULT_MAX_FILES);
    const tailBytes = Math.max(4096, options.maxTailBytes ?? DEFAULT_MAX_TAIL_BYTES);
    for (const file of walked.files.slice(0, limit)) {
      if (controller.signal.aborted) break;
      filesInspected += 1;
      const lines = await readTailLinesAsync(file.filePath, tailBytes, controller.signal);
      if (controller.signal.aborted) break;
      const found = extractLatestRateLimitsFromLines(lines, Math.round(file.mtimeMs));
      if (found && hasQuotaWindows(found)) {
        return {
          snapshot: found,
          sawNullLimits: false,
          timedOut,
          entriesScanned,
          filesInspected,
        };
      }
      if (linesHaveNullRateLimits(lines)) sawNullLimits = true;
      if (found && !fallbackMeta) fallbackMeta = found;
      await yieldToEventLoop();
    }
    return {
      snapshot: fallbackMeta,
      sawNullLimits,
      timedOut,
      entriesScanned,
      filesInspected,
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onExternalAbort);
  }
}

/** Zero-token, zero-network read-only sniff of Codex `rate_limits` from local rollouts. */
export function sniffCodexRolloutRateLimits(
  options: CodexRolloutSniffOptions = {},
): CodexRateLimitsSnapshot | null {
  return sniffCodexRolloutDetails(options).snapshot;
}

export async function sniffCodexRolloutRateLimitsAsync(
  options: CodexRolloutSniffOptions = {},
): Promise<CodexRateLimitsSnapshot | null> {
  return (await sniffCodexRolloutDetailsAsync(options)).snapshot;
}

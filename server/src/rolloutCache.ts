import crypto from "node:crypto";
import fs from "node:fs";
import type { HostConnection } from "./rpc/host-connection.js";
import { clearHostDirectSshExec, execRemoteShellWithSshFallback } from "./rpc/sshExecFallback.js";
import {
  createRolloutScanState,
  readRolloutWindow,
  scanRolloutInto,
  scanRolloutSnapshot,
  trimRolloutTurns,
  type LiveSnapshot,
  type LiveTurn,
  type RolloutScanState,
} from "./rollout.js";
import {
  buildRemoteZstdWindowScript,
  isZstdRolloutPath,
  readLocalZstdWindow,
} from "./rolloutZstd.js";
import type { SessionUsage } from "./sessions.js";

/**
 * A rollout file grows from the end. Caching the parsed state together with
 * the byte offset lets a poll stat one number and return without reading the
 * 1.5-2s transcript again; a growing poll reads only the appended records.
 */
const MAX_ENTRIES = 24;
const MAX_ENTRIES_PER_HOST = 8;
const MAX_TURNS = 200;
const MAX_REQUESTED_TURNS = 500;
const MAX_ITEMS_PER_TURN = 400;
const WINDOW_BYTES = 12 * 1024 * 1024;
const FALLBACK_BYTES = 2 * 1024 * 1024;
const BOUNDARY_BYTES = 64;
const MAX_INCREMENT_BYTES = 8 * 1024 * 1024;
const TASK_STARTED_MARKER = '"type":"task_started"';

export const ROLLOUT_CACHE_LIMITS = {
  entries: MAX_ENTRIES,
  entriesPerHost: MAX_ENTRIES_PER_HOST,
  turns: MAX_TURNS,
};

export interface RolloutIdentity {
  size: number;
  mtimeMs: number;
  ino: number | null;
}

export interface RolloutLoadResult {
  turns: LiveTurn[];
  running: boolean;
  version: string;
  parsed: boolean;
  cached: boolean;
  mode: "cached" | "append" | "full" | "text" | "missing" | "unavailable";
  bytesRead: number;
  usage: SessionUsage | null;
  hasOlder: boolean;
}

interface RolloutCacheEntry {
  key: string;
  hostId: string;
  threadId: string;
  path: string;
  cwd: string | null;
  mode: "stat" | "text";
  identity: RolloutIdentity | null;
  offset: number;
  boundary: Buffer;
  digest: string;
  state: RolloutScanState;
  version: string;
  lastAccessAt: number;
  parsedCount: number;
  requestedTurns: number;
  coveredFromStart: boolean;
}

const cache = new Map<string, RolloutCacheEntry>();
const inFlightLoads = new Map<string, Promise<RolloutLoadResult>>();

const counters = {
  stats: 0,
  reads: 0,
  parses: 0,
  fullParses: 0,
  appendParses: 0,
  bytesRead: 0,
  cachedHits: 0,
};

export function rolloutCacheStats(): {
  entries: number;
  stats: number;
  reads: number;
  parses: number;
  fullParses: number;
  appendParses: number;
  bytesRead: number;
  cachedHits: number;
  byHost: Record<string, number>;
} {
  const byHost: Record<string, number> = {};
  for (const entry of cache.values()) {
    byHost[entry.hostId] = (byHost[entry.hostId] ?? 0) + 1;
  }
  return { entries: cache.size, ...counters, byHost };
}

export function clearRolloutCache(hostId?: string): void {
  clearHostDirectSshExec(hostId);
  if (!hostId) {
    cache.clear();
    return;
  }
  for (const [key, entry] of cache) {
    if (entry.hostId === hostId) cache.delete(key);
  }
}

export interface RolloutCacheMetadata {
  key: string;
  hostId: string;
  threadId: string;
  cwd: string | null;
  lastAccessAt: number;
}

/** Evict matching rollout cache entries without exposing transcript contents. */
export function pruneRolloutCache(
  shouldEvict: (entry: RolloutCacheMetadata) => boolean,
): { evicted: number; remaining: number } {
  let evicted = 0;
  for (const [key, entry] of [...cache]) {
    if (inFlightLoads.has(key)) continue;
    if (
      shouldEvict({
        key: entry.key,
        hostId: entry.hostId,
        threadId: entry.threadId,
        cwd: entry.cwd,
        lastAccessAt: entry.lastAccessAt,
      })
    ) {
      cache.delete(key);
      evicted += 1;
    }
  }
  return { evicted, remaining: cache.size };
}

function hashOf(text: string): string {
  return crypto.createHash("sha1").update(text).digest("hex");
}

function boundaryOf(bytes: Buffer): Buffer {
  return bytes.length > BOUNDARY_BYTES ? bytes.subarray(bytes.length - BOUNDARY_BYTES) : bytes;
}

function sameIdentity(left: RolloutIdentity, right: RolloutIdentity): boolean {
  return left.size === right.size && left.mtimeMs === right.mtimeMs && left.ino === right.ino;
}

function sameBuffer(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && left.equals(right);
}

function shellQuote(value: string): string {
  return value.replace(/'/g, `'\\''`);
}

function statKind(connection: HostConnection, filePath: string): "local" | "remote" | "text" {
  if (connection.host.config.kind === "local") return "local";
  if (/^[A-Za-z]:[\\/]/.test(filePath)) return "text";
  return "remote";
}

async function localStat(filePath: string): Promise<RolloutIdentity | "missing" | null> {
  try {
    const stat = await fs.promises.stat(filePath);
    return { size: stat.size, mtimeMs: stat.mtimeMs, ino: Number(stat.ino) };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : null;
  }
}

async function remoteStat(
  connection: HostConnection,
  filePath: string,
  signal?: AbortSignal,
): Promise<RolloutIdentity | "missing" | null> {
  signal?.throwIfAborted();
  const quoted = shellQuote(filePath);
  const script =
    `if [ ! -e '${quoted}' ]; then printf 'missing\n'; exit 0; fi; ` +
    `s=$(stat -c %s -- '${quoted}' 2>/dev/null || stat -f %z -- '${quoted}' 2>/dev/null) || { printf 'unsupported\n'; exit 0; }; ` +
    `i=$(stat -c %i -- '${quoted}' 2>/dev/null || stat -f %i -- '${quoted}' 2>/dev/null) || i=0; ` +
    `m=$(date -r '${quoted}' +%s%3N 2>/dev/null); ` +
    `if [ -z "$m" ]; then ` +
    `sm=$(stat -c %Y -- '${quoted}' 2>/dev/null || stat -f %m -- '${quoted}' 2>/dev/null); ` +
    `if [ -n "$sm" ]; then m=$((sm * 1000)); else m=0; fi; fi; ` +
    `printf '%s %s %s\n' "$s" "$m" "$i"`;
  try {
    counters.stats += 1;
    const result = await execRemoteShellWithSshFallback(connection, script, { timeoutMs: 8_000, signal, stdoutLimitBytes: 64 * 1024, skipPathBootstrap: true });
    signal?.throwIfAborted();
    if (result.exitCode !== 0) return null;
    const line = String(result.stdout ?? "").trim();
    if (line === "missing") return "missing";
    if (line === "unsupported" || !line) return null;
    const [size, mtime, ino] = line.split(/\s+/);
    if (!size || !mtime) return null;
    const parsedSize = Number(size);
    const parsedMtime = Number(mtime);
    if (!Number.isFinite(parsedSize) || !Number.isFinite(parsedMtime)) return null;
    const parsedIno = Number(ino);
    return {
      size: parsedSize,
      mtimeMs: parsedMtime,
      ino: Number.isFinite(parsedIno) ? parsedIno : null,
    };
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    return null;
  }
}

async function statRollout(
  connection: HostConnection,
  filePath: string,
  signal?: AbortSignal,
): Promise<RolloutIdentity | "missing" | null> {
  signal?.throwIfAborted();
  const kind = statKind(connection, filePath);
  if (kind === "local") {
    counters.stats += 1;
    const value = await localStat(filePath);
    signal?.throwIfAborted();
    return value;
  }
  if (kind === "remote") return remoteStat(connection, filePath, signal);
  return null;
}

async function readLocalRange(
  filePath: string,
  start: number,
  maxBytes = WINDOW_BYTES,
  signal?: AbortSignal,
): Promise<Buffer> {
  signal?.throwIfAborted();
  const handle = await fs.promises.open(filePath, "r");
  try {
    signal?.throwIfAborted();
    const size = (await handle.stat()).size;
    signal?.throwIfAborted();
    const from = Math.max(0, Math.min(start, size));
    const length = Math.min(Math.max(0, size - from), Math.max(0, maxBytes));
    if (length <= 0) return Buffer.alloc(0);
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, read, length - read, from + read);
      if (bytesRead <= 0) break;
      read += bytesRead;
    }
    return read === length ? buffer : buffer.subarray(0, read);
  } finally {
    await handle.close();
  }
}

async function readRangeToEnd(
  connection: HostConnection,
  filePath: string,
  start: number,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  signal?.throwIfAborted();
  const kind = statKind(connection, filePath);
  if (kind === "local") {
    counters.reads += 1;
    return await readLocalRange(filePath, start, MAX_INCREMENT_BYTES + BOUNDARY_BYTES, signal);
  }
  if (kind === "text") return null;
  const quoted = shellQuote(filePath);
  counters.reads += 1;
  try {
    const result = await execRemoteShellWithSshFallback(connection, `tail -c +${start + 1} -- '${quoted}' | base64`, { timeoutMs: 20_000, signal, stdoutLimitBytes: Math.ceil((MAX_INCREMENT_BYTES + BOUNDARY_BYTES) * 1.4), skipPathBootstrap: true });
    signal?.throwIfAborted();
    if (result.exitCode !== 0) return null;
    return Buffer.from(result.stdout.replace(/\s+/g, ""), "base64");
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    return null;
  }
}

interface WindowReadResult {
  text: string;
  coveredFromStart: boolean;
}

async function readLocalWindow(
  filePath: string,
  turns: number,
  signal?: AbortSignal,
): Promise<WindowReadResult> {
  signal?.throwIfAborted();
  const size = (await fs.promises.stat(filePath)).size;
  signal?.throwIfAborted();
  const tailBytes = Math.min(size, WINDOW_BYTES);
  const fullFileInTail = size <= WINDOW_BYTES;
  const tailStart = size - tailBytes;
  const tail = await readLocalRange(filePath, tailStart, tailBytes, signal);
  const marker = Buffer.from(TASK_STARTED_MARKER);
  let searchAt = tail.length;
  let boundary = -1;
  let found = 0;
  for (; found < turns; found += 1) {
    const previous = tail.lastIndexOf(marker, searchAt - 1);
    if (previous < 0) break;
    boundary = previous;
    searchAt = previous;
  }
  const hasEarlierMarker =
    boundary > 0 ? tail.lastIndexOf(marker, boundary - 1) >= 0 : false;
  let start: number;
  let coveredFromStart = false;
  if (fullFileInTail && (!hasEarlierMarker || found < turns)) {
    start = 0;
    coveredFromStart = true;
  } else if (boundary >= 0) {
    const newline = tail.lastIndexOf(0x0a, boundary);
    start = tailStart + newline + 1;
    coveredFromStart = start === 0;
  } else {
    start = fullFileInTail ? 0 : Math.max(0, size - FALLBACK_BYTES);
    coveredFromStart = start === 0;
  }
  const sliceOffset = Math.max(0, start - tailStart);
  const text =
    sliceOffset === 0
      ? tail.toString("utf8")
      : tail.subarray(sliceOffset).toString("utf8");
  return { text, coveredFromStart };
}

async function readWindowText(
  connection: HostConnection,
  filePath: string,
  turns: number,
  signal?: AbortSignal,
): Promise<WindowReadResult | null> {
  signal?.throwIfAborted();
  const normalized = Math.max(1, turns);
  const kind = statKind(connection, filePath);
  const zstd = isZstdRolloutPath(filePath);
  if (kind === "local") {
    counters.reads += 1;
    return zstd
      ? await readLocalZstdWindow(filePath, normalized, WINDOW_BYTES, FALLBACK_BYTES, TASK_STARTED_MARKER, signal)
      : await readLocalWindow(filePath, normalized, signal);
  }
  if (kind === "text") {
    if (connection.host.config.kind !== "agent") return null;
    counters.reads += 1;
    const text = await readRolloutWindow(connection.host.config, filePath, normalized);
    signal?.throwIfAborted();
    return { text, coveredFromStart: false };
  }
  const quoted = shellQuote(filePath);
  const fullMarker = "__SOVREL_FULL__\n";
  const script = zstd
    ? buildRemoteZstdWindowScript(quoted, normalized, WINDOW_BYTES, FALLBACK_BYTES, TASK_STARTED_MARKER)
    : `sz=$(stat -c %s -- '${quoted}' 2>/dev/null || stat -f %z -- '${quoted}' 2>/dev/null || printf '0'); ` +
      `if [ "$sz" -gt 0 ] && [ "$sz" -le ${WINDOW_BYTES} ]; then ` +
      `c=$(grep -c -F '${TASK_STARTED_MARKER}' -- '${quoted}' 2>/dev/null || printf '0'); ` +
      `if [ "$c" -le ${normalized} ]; then printf '__SOVREL_FULL__\\n'; cat -- '${quoted}'; exit 0; fi; fi; ` +
      `o=$(tail -c ${WINDOW_BYTES} -- '${quoted}' | grep -b -F '${TASK_STARTED_MARKER}' | tail -n ${normalized} | head -n 1 | cut -d: -f1); ` +
      `if [ -n "$o" ]; then tail -c ${WINDOW_BYTES} -- '${quoted}' | tail -c +$((o+1)); ` +
      `else tail -c ${FALLBACK_BYTES} -- '${quoted}'; fi`;
  counters.reads += 1;
  try {
    const result = await execRemoteShellWithSshFallback(connection, script, { timeoutMs: 40_000, signal, stdoutLimitBytes: WINDOW_BYTES + 1024 * 1024, skipPathBootstrap: true });
    signal?.throwIfAborted();
    if (result.exitCode === 0 && result.stdout) {
      return result.stdout.startsWith(fullMarker)
        ? { text: result.stdout.slice(fullMarker.length), coveredFromStart: true }
        : { text: result.stdout, coveredFromStart: false };
    }
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    /* fall through to the agent window */
  }
  if (connection.host.config.kind === "agent") {
    counters.reads += 1;
    try {
      const text = await readRolloutWindow(connection.host.config, filePath, normalized);
      signal?.throwIfAborted();
      return { text, coveredFromStart: false };
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      return null;
    }
  }
  return null;
}

function snapshotOf(entry: RolloutCacheEntry): LiveSnapshot {
  return scanRolloutSnapshot(entry.state);
}

function resultOf(
  entry: RolloutCacheEntry,
  parsed: boolean,
  cached: boolean,
  mode: RolloutLoadResult["mode"],
  bytesRead: number,
): RolloutLoadResult {
  const snapshot = snapshotOf(entry);
  return {
    turns: snapshot.turns,
    running: snapshot.running,
    version: entry.version,
    parsed,
    cached,
    mode,
    bytesRead,
    usage: snapshot.usage,
    hasOlder: !entry.coveredFromStart,
  };
}

function missingResult(mode: "missing" | "unavailable"): RolloutLoadResult {
  return {
    turns: [],
    running: false,
    version: mode,
    parsed: false,
    cached: false,
    mode,
    bytesRead: 0,
    usage: null,
    hasOlder: false,
  };
}

function touch(entry: RolloutCacheEntry): void {
  entry.lastAccessAt = Date.now();
  cache.set(entry.key, entry);
  enforceLimits(entry.hostId);
}

/** Bounded by both the Host count and the total session count. */
function enforceLimits(hostId: string): void {
  const perHost = [...cache.values()]
    .filter((entry) => entry.hostId === hostId)
    .sort((left, right) => left.lastAccessAt - right.lastAccessAt);
  while (perHost.length > MAX_ENTRIES_PER_HOST) {
    const oldest = perHost.shift();
    if (oldest) cache.delete(oldest.key);
  }
  while (cache.size > MAX_ENTRIES) {
    const oldest = [...cache.values()].sort(
      (left, right) => left.lastAccessAt - right.lastAccessAt,
    )[0];
    if (!oldest) break;
    cache.delete(oldest.key);
  }
}

function logParse(
  entry: RolloutCacheEntry,
  mode: "full" | "append",
  bytesRead: number,
  startedAt: number,
): void {
  const snapshot = snapshotOf(entry);
  const items = snapshot.turns.reduce((total, turn) => total + turn.items.length, 0);
  process.stdout.write(
    `[session] ${entry.threadId.slice(0, 8)} source=rollout turns=${snapshot.turns.length} ` +
      `items=${items} mode=${mode} bytes=${bytesRead} ${Date.now() - startedAt}ms\n`,
  );
}

async function loadTextWindow(
  connection: HostConnection,
  key: string,
  hostId: string,
  threadId: string,
  filePath: string,
  cwd: string | null,
  turns: number,
  known: RolloutCacheEntry | null,
  signal?: AbortSignal,
): Promise<RolloutLoadResult> {
  signal?.throwIfAborted();
  const startedAt = Date.now();
  let windowRead: WindowReadResult | null = null;
  try {
    windowRead = await readWindowText(connection, filePath, turns, signal);
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    windowRead = null;
  }
  if (windowRead === null) return missingResult("unavailable");
  const { text, coveredFromStart } = windowRead;
  const bytesRead = Buffer.byteLength(text, "utf8");
  counters.bytesRead += bytesRead;
  const digest = hashOf(text);
  if (known && known.mode === "text" && known.digest === digest) {
    counters.cachedHits += 1;
    known.lastAccessAt = Date.now();
    touch(known);
    return resultOf(known, false, true, "cached", 0);
  }

  const state = createRolloutScanState(MAX_ITEMS_PER_TURN);
  scanRolloutInto(state, text, hostId, cwd);
  trimRolloutTurns(state, Math.max(MAX_TURNS, turns));
  counters.parses += 1;
  counters.fullParses += 1;
  const entry: RolloutCacheEntry = {
    key,
    hostId,
    threadId,
    path: filePath,
    cwd,
    mode: "text",
    identity: null,
    offset: 0,
    boundary: Buffer.alloc(0),
    digest,
    state,
    version: `text:${digest}`,
    lastAccessAt: Date.now(),
    parsedCount: (known?.parsedCount ?? 0) + 1,
    requestedTurns: turns,
    coveredFromStart,
  };
  touch(entry);
  logParse(entry, "full", bytesRead, startedAt);
  return resultOf(entry, true, false, "text", bytesRead);
}

async function appendParse(
  connection: HostConnection,
  entry: RolloutCacheEntry,
  identity: RolloutIdentity,
  signal?: AbortSignal,
): Promise<RolloutLoadResult | null> {
  signal?.throwIfAborted();
  const startedAt = Date.now();
  const overlap = Math.min(BOUNDARY_BYTES, entry.offset);
  const chunk = await readRangeToEnd(connection, entry.path, entry.offset - overlap, signal);
  if (!chunk) return null;
  counters.bytesRead += chunk.length;
  if (chunk.length < overlap) return null;
  if (!sameBuffer(chunk.subarray(0, overlap), entry.boundary)) return null;

  const freshText = chunk.subarray(overlap).toString("utf8");
  const cut = freshText.lastIndexOf("\n") + 1;
  let parsed = false;
  if (cut > 0) {
    const consumed = freshText.slice(0, cut);
    scanRolloutInto(entry.state, consumed, entry.hostId, entry.cwd);
    const keepTurns = Math.max(MAX_TURNS, entry.requestedTurns);
    if (entry.state.turns.size > keepTurns) entry.coveredFromStart = false;
    trimRolloutTurns(entry.state, keepTurns);
    const consumedBytes = Buffer.byteLength(consumed, "utf8");
    entry.offset += consumedBytes;
    entry.boundary = boundaryOf(Buffer.concat([entry.boundary, Buffer.from(consumed, "utf8")]));
    entry.digest = hashOf(`${entry.digest}:${consumed}`);
    counters.parses += 1;
    counters.appendParses += 1;
    parsed = true;
  }

  let after: RolloutIdentity | "missing" | null = null;
  try {
    after = await statRollout(connection, entry.path, signal);
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    after = null;
  }
  entry.identity = after && after !== "missing" ? after : identity;
  entry.version = `${entry.mode}:${entry.identity.size}:${entry.offset}:${entry.digest}`;
  touch(entry);
  if (parsed) logParse(entry, "append", chunk.length, startedAt);
  return resultOf(entry, parsed, false, "append", chunk.length);
}

async function fullParse(
  connection: HostConnection,
  key: string,
  hostId: string,
  threadId: string,
  filePath: string,
  cwd: string | null,
  turns: number,
  identity: RolloutIdentity,
  known: RolloutCacheEntry | null,
  signal?: AbortSignal,
): Promise<RolloutLoadResult> {
  signal?.throwIfAborted();
  const startedAt = Date.now();
  let windowRead: WindowReadResult | null = null;
  try {
    windowRead = await readWindowText(connection, filePath, turns, signal);
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    windowRead = null;
  }
  if (windowRead === null) {
    cache.delete(key);
    return missingResult("unavailable");
  }
  const { text, coveredFromStart } = windowRead;
  const textBytes = Buffer.byteLength(text, "utf8");
  counters.bytesRead += textBytes;

  const state = createRolloutScanState(MAX_ITEMS_PER_TURN);
  scanRolloutInto(state, text, hostId, cwd);
  const keepTurns = Math.max(MAX_TURNS, turns);
  const trimmed = state.turns.size > keepTurns;
  trimRolloutTurns(state, keepTurns);
  const cut = text.lastIndexOf("\n") + 1;
  const consumed = text.slice(0, cut);
  const consumedBytes = Buffer.byteLength(consumed, "utf8");
  const start = Math.max(0, identity.size - textBytes);

  let after: RolloutIdentity | "missing" | null = null;
  if (statKind(connection, filePath) === "local") {
    try {
      after = await statRollout(connection, filePath, signal);
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      after = null;
    }
  }
  const current = after && after !== "missing" ? after : identity;
  counters.parses += 1;
  counters.fullParses += 1;
  const entry: RolloutCacheEntry = {
    key,
    hostId,
    threadId,
    path: filePath,
    cwd,
    mode: "stat",
    identity: current,
    offset: start + consumedBytes,
    boundary: boundaryOf(Buffer.from(consumed, "utf8")),
    digest: hashOf(consumed),
    state,
    version: `stat:${current.size}:${start + consumedBytes}:${hashOf(consumed)}`,
    lastAccessAt: Date.now(),
    parsedCount: (known?.parsedCount ?? 0) + 1,
    requestedTurns: turns,
    coveredFromStart: (coveredFromStart || start === 0) && !trimmed,
  };
  touch(entry);
  logParse(entry, "full", textBytes, startedAt);
  return resultOf(entry, true, false, "full", textBytes);
}

export async function loadRollout(
  connection: HostConnection,
  hostId: string,
  threadId: string,
  filePath: string,
  options: { turns?: number; cwd?: string | null; signal?: AbortSignal } = {},
): Promise<RolloutLoadResult> {
  options.signal?.throwIfAborted();
  const key = `${hostId}:${threadId}`;
  const cwd = options.cwd ?? null;
  const turns = Math.min(Math.max(Number(options.turns || 80), 1), MAX_REQUESTED_TURNS);
  const flightKey = `${key}\0${filePath}\0${cwd ?? ""}\0${turns}`;
  const existingFlight = inFlightLoads.get(flightKey);
  if (existingFlight) return await abortableRollout(existingFlight, options.signal);

  const task = loadRolloutUncached(
    connection,
    key,
    hostId,
    threadId,
    filePath,
    cwd,
    turns,
    options.signal,
  ).finally(
    () => {
      if (inFlightLoads.get(flightKey) === task) inFlightLoads.delete(flightKey);
    },
  );
  inFlightLoads.set(flightKey, task);
  return await abortableRollout(task, options.signal);
}

async function loadRolloutUncached(
  connection: HostConnection,
  key: string,
  hostId: string,
  threadId: string,
  filePath: string,
  cwd: string | null,
  turns: number,
  signal?: AbortSignal,
): Promise<RolloutLoadResult> {
  signal?.throwIfAborted();
  let entry: RolloutCacheEntry | null = cache.get(key) ?? null;
  if (entry && (entry.path !== filePath || entry.cwd !== cwd)) {
    cache.delete(key);
    entry = null;
  }

  const kind = statKind(connection, filePath);
  if (kind === "text") {
    if (entry?.mode === "stat") {
      cache.delete(key);
      entry = null;
    }
    return await loadTextWindow(connection, key, hostId, threadId, filePath, cwd, turns, entry, signal);
  }
  if (entry?.mode === "text") {
    cache.delete(key);
    entry = null;
  }

  const identity = await statRollout(connection, filePath, signal);
  if (identity === "missing") {
    cache.delete(key);
    return missingResult("missing");
  }
  if (!identity) {
    // A transient probe failure is not a reason to fall back to the expensive
    // thread/timeline read; keep serving the parsed state until the probe works.
    if (entry?.identity) {
      counters.cachedHits += 1;
      touch(entry);
      return resultOf(entry, false, true, "cached", 0);
    }
    if (connection.host.config.kind === "agent") {
      return await loadTextWindow(connection, key, hostId, threadId, filePath, cwd, turns, entry, signal);
    }
    return missingResult("unavailable");
  }

  if (
    entry?.identity &&
    sameIdentity(entry.identity, identity) &&
    (entry.coveredFromStart || turns <= entry.requestedTurns)
  ) {
    counters.cachedHits += 1;
    touch(entry);
    return resultOf(entry, false, true, "cached", 0);
  }

  if (
    !isZstdRolloutPath(filePath) &&
    entry?.identity &&
    (entry.coveredFromStart || turns <= entry.requestedTurns) &&
    entry.identity.ino === identity.ino &&
    identity.size > entry.offset &&
    identity.size - entry.offset <= MAX_INCREMENT_BYTES
  ) {
    const appended = await appendParse(connection, entry, identity, signal);
    if (appended) return appended;
  }

  return await fullParse(connection, key, hostId, threadId, filePath, cwd, turns, identity, entry, signal);
}

async function abortableRollout<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return await new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason ?? new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

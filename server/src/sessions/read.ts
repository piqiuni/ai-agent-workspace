import fs from "node:fs";
import path from "node:path";
import { withoutHarnessContext } from "../chatProjection.js";
import { loadRollout } from "../rolloutCache.js";
import { isLocalCodexThreadHubOwned } from "../providers/codex/ephemeralTurn.js";
import { inspectLocalCodexExternalBusy } from "../providers/codex/writerLock.js";
import type { HostConnection } from "../rpc/host-connection.js";
import { resolveLocalCodexHome } from "../usage/collectorCodex.js";
import {
  cachedSession,
  cachedSummary,
  getSessionCacheEntry,
  rememberSession,
  rememberSummary,
  updateSummaryActivity,
} from "./cache.js";
import { pairToolCalls } from "./toolItems.js";
import { mapItem, mapThread, mapTurn, normalizeEpoch } from "./transcript.js";
import {
  normalizeExternalActivity,
  withExternalActivity,
} from "./ownershipEvidence.js";
import type {
  FileHit,
  ListOptions,
  SessionReadResult,
  SessionSummary,
  SessionUsage,
  TranscriptTurn,
} from "./types.js";

export async function listSessions(
  connection: HostConnection,
  options: ListOptions,
): Promise<{ sessions: SessionSummary[]; nextCursor: string | null }> {
  options.signal?.throwIfAborted();
  const limit = Math.min(Math.max(Number(options.limit || 60), 1), 200);
  const result = await connection.request<{ data?: unknown[]; nextCursor?: string | null }>(
    "thread/list",
    {
      limit,
      cursor: options.cursor ?? null,
      sortKey: "updated_at",
      sortDirection: "desc",
      useStateDbOnly: false,
      searchTerm: options.search?.trim() || null,
    },
    options.requestTimeoutMs ?? 90_000,
    options.signal,
  );
  options.signal?.throwIfAborted();
  const rows = Array.isArray(result?.data) ? result.data : [];
  const sessions = rows.map(mapThread).filter((session) => session.id);
  for (const session of sessions) {
    const known = cachedSession(connection.host.id, session.id);
    const cachedTurnStatus = known?.turns.at(-1)?.status ?? null;
    const cachedActivityAt = Math.max(
      0,
      ...(known?.turns ?? []).flatMap((turn) => [
        Number(turn.completedAt ?? 0),
        Number(turn.startedAt ?? 0),
      ]),
    );
    if (cachedActivityAt > 0) {
      session.updatedAt = Math.max(session.updatedAt ?? 0, cachedActivityAt);
    }
    // Never leak a stale inProgress/running turn status onto a static idle session.
    session.lastTurnStatus =
      session.status !== "running" &&
      cachedTurnStatus &&
      /inprogress|running|active/i.test(cachedTurnStatus)
        ? null
        : cachedTurnStatus;
    rememberSummary(connection.host.id, session.id, session);
  }
  if (connection.host.config.kind === "local") {
    for (const session of sessions) {
      const hubOwned = isLocalCodexThreadHubOwned(connection.host.id, session.id);
      if (hubOwned) {
        session.status = "running";
        session.liveOwner = "hub";
        session.ownership = "hub-owned";
        session.externalBusy = false;
        session.externalActivity = null;
      } else {
        const lockInfo = inspectLocalCodexExternalBusy(session.id, {
          hubOwned: false,
          codexHome: connection.host.config.codexHome,
        });
        if (lockInfo.externalBusy) {
          const observedAt = Date.now();
          Object.assign(
            session,
            withExternalActivity(session, {
              source: "codex-writer-lock",
              observedAt,
              expiresAt: observedAt + 15_000,
            }),
          );
        } else {
          Object.assign(
            session,
            normalizeExternalActivity(
              { ...session, externalBusy: false, liveOwner: null },
            ),
          );
        }
      }
      Object.assign(session, normalizeExternalActivity(session));
    }
  }
  for (const session of sessions) {
    Object.assign(session, normalizeExternalActivity(session));
    rememberSummary(connection.host.id, session.id, session);
  }
  options.signal?.throwIfAborted();
  return { sessions, nextCursor: result?.nextCursor ?? null };
}

function workspaceEntryScore(rel: string, name: string, qLower: string): number {
  if (!qLower) return 10;
  const nameLower = name.toLowerCase();
  const relLower = rel.toLowerCase();
  if (nameLower === qLower) return 0;
  if (nameLower.startsWith(qLower)) return 1;
  if (nameLower.includes(qLower)) return 2;
  if (relLower.includes(qLower)) return 3;
  let qi = 0;
  for (let i = 0; i < nameLower.length && qi < qLower.length; i += 1) {
    if (nameLower[i] === qLower[qi]) qi += 1;
  }
  if (qi === qLower.length) return 4;
  return 99;
}

/** File and parent-folder mentions for the composer. The app-server owns the
 * workspace index, so this works for ssh and agent hosts without a second copy. */
export async function searchFiles(
  connection: HostConnection,
  roots: string[],
  query: string,
  limit = 40,
): Promise<FileHit[]> {
  const cleaned = roots.filter(Boolean);
  if (cleaned.length === 0) return [];
  const boundedLimit = Math.min(Math.max(limit, 1), 100);
  const result = await connection.request<{ files?: unknown[] }>(
    "fuzzyFileSearch",
    { query, roots: cleaned, limit: boundedLimit },
    12_000,
  );
  const qLower = query.trim().toLowerCase();
  const fileHits: FileHit[] = [];
  const dirMap = new Map<string, FileHit>();
  for (const entry of result.files ?? []) {
    const record = (entry ?? {}) as Record<string, unknown>;
    const rawPath = typeof record.path === "string" ? record.path : "";
    if (!rawPath) continue;
    const normalized = rawPath.replace(/\\/g, "/");
    if (/(^|\/)\.git(\/|$)/.test(normalized) || /(^|\/)node_modules(\/|$)/.test(normalized)) continue;
    const root = typeof record.root === "string" ? record.root : cleaned[0]!;
    const name = typeof record.file_name === "string"
      ? record.file_name
      : normalized.split("/").pop() ?? normalized;
    fileHits.push({ path: normalized, root, name, kind: "file" });

    const parts = normalized.split("/").filter(Boolean);
    for (let i = 1; i < parts.length; i += 1) {
      const dirRel = parts.slice(0, i).join("/");
      const dirName = parts[i - 1]!;
      const key = `${root}\0${dirRel}`;
      if (dirMap.has(key)) continue;
      if (!qLower || workspaceEntryScore(dirRel, dirName, qLower) < 99) {
        dirMap.set(key, { path: dirRel, root, name: dirName, kind: "dir" });
      }
    }
  }
  const combined = [...dirMap.values(), ...fileHits];
  combined.sort((a, b) => {
    const sa = workspaceEntryScore(a.path, a.name, qLower);
    const sb = workspaceEntryScore(b.path, b.name, qLower);
    if (sa !== sb) return sa - sb;
    const da = a.path.split("/").length;
    const db = b.path.split("/").length;
    if (da !== db) return da - db;
    if (!qLower && a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    return a.path.localeCompare(b.path);
  });
  return combined.slice(0, boundedLimit);
}

const MAX_LOCAL_ROLLOUT_WALK_DEPTH = 4;
const MAX_LOCAL_ROLLOUT_SCAN_ENTRIES = 6000;
const LOCAL_ROLLOUT_MISS_TTL_MS = 30_000;
const MAX_LOCAL_ROLLOUT_MISS_ENTRIES = 512;
const localRolloutMissCache = new Map<string, number>();
const inFlightSessionReads = new Map<string, Promise<SessionReadResult>>();

export function clearLocalRolloutMissCache(): void {
  localRolloutMissCache.clear();
}

/** Fallback lookup for local Codex rollout JSONL when `thread/read` omits `path`. */
export function findLocalRolloutPath(
  codexHome: string | undefined,
  threadId: string,
): string | null {
  const cleanId = threadId.trim();
  if (!cleanId || cleanId.includes("/") || cleanId.includes("\\") || cleanId.includes("..")) {
    return null;
  }
  const resolvedHome = resolveLocalCodexHome(codexHome);
  const missKey = `${resolvedHome}\0${cleanId}`;
  const now = Date.now();
  const missUntil = localRolloutMissCache.get(missKey);
  if (missUntil !== undefined) {
    if (now < missUntil) return null;
    localRolloutMissCache.delete(missKey);
  }
  const sessionsRoot = path.join(resolvedHome, "sessions");
  const rememberMiss = (): null => {
    if (localRolloutMissCache.size >= MAX_LOCAL_ROLLOUT_MISS_ENTRIES) {
      for (const [key, expiresAt] of localRolloutMissCache) {
        if (now >= expiresAt) localRolloutMissCache.delete(key);
      }
      if (localRolloutMissCache.size >= MAX_LOCAL_ROLLOUT_MISS_ENTRIES) {
        const oldestKey = localRolloutMissCache.keys().next().value;
        if (oldestKey !== undefined) localRolloutMissCache.delete(oldestKey);
      }
    }
    localRolloutMissCache.set(missKey, now + LOCAL_ROLLOUT_MISS_TTL_MS);
    return null;
  };
  if (!fs.existsSync(sessionsRoot)) return rememberMiss();
  const targetSuffix = `${cleanId}.jsonl`.toLowerCase();
  const zstSuffix = `${cleanId}.jsonl.zst`.toLowerCase();
  let zstFallback: string | null = null;
  let scanned = 0;
  const walk = (dir: string, depth: number): string | null => {
    if (depth > MAX_LOCAL_ROLLOUT_WALK_DEPTH || scanned >= MAX_LOCAL_ROLLOUT_SCAN_ENTRIES) {
      return null;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    // Scan newest date folders first (YYYY/MM/DD lexicographically descending).
    entries.sort((left, right) => right.name.localeCompare(left.name));
    for (const entry of entries) {
      scanned += 1;
      if (scanned > MAX_LOCAL_ROLLOUT_SCAN_ENTRIES) return null;
      const fullPath = path.join(dir, entry.name);
      const lower = entry.name.toLowerCase();
      if (entry.isFile() && lower.endsWith(targetSuffix)) {
        return fullPath;
      }
      if (entry.isFile() && !zstFallback && lower.endsWith(zstSuffix)) {
        zstFallback = fullPath;
      }
      if (entry.isDirectory()) {
        const hit = walk(fullPath, depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  };
  const found = walk(sessionsRoot, 0) ?? zstFallback;
  if (found) {
    localRolloutMissCache.delete(missKey);
    return found;
  }
  return rememberMiss();
}

const NON_ROLLOUT_IDLE_CACHE_TTL_MS = 30_000;
const NON_ROLLOUT_VERSION_RE = /^(?:timeline|turns|empty):/;

export function computeNonRolloutVersion(
  source: string,
  session: Pick<SessionSummary, "updatedAt" | "status">,
  turns: readonly TranscriptTurn[],
): string {
  const lastTurn = turns.at(-1);
  const lastItem = lastTurn?.items.at(-1);
  const lastItemLen = typeof lastItem?.text === "string" ? lastItem.text.length : 0;
  return [
    source,
    session.updatedAt ?? 0,
    session.status,
    turns.length,
    lastTurn?.id ?? "",
    lastTurn?.status ?? "",
    lastTurn?.items.length ?? 0,
    lastItem?.id ?? "",
    lastItemLen,
  ].join(":");
}

export async function readSession(
  connection: HostConnection,
  hostId: string,
  threadId: string,
  options: {
    turns?: number;
    live?: boolean;
    timelineLimit?: number;
    fresh?: boolean;
    quiet?: boolean;
    nonRolloutCacheTtlMs?: number;
    session?: SessionSummary | null;
    signal?: AbortSignal;
  } = {},
): Promise<SessionReadResult> {
  options.signal?.throwIfAborted();
  const limit = Math.min(Math.max(Number(options.turns || 80), 1), 500);
  const cacheKey = `${hostId}:${threadId}`;
  const cached = getSessionCacheEntry(cacheKey);
  const cacheTtlMs = !options.live
    ? 60_000
    : cached?.value.session.status === "running"
      ? 2_500
      : cached?.version && NON_ROLLOUT_VERSION_RE.test(cached.version)
        ? (options.nonRolloutCacheTtlMs ?? NON_ROLLOUT_IDLE_CACHE_TTL_MS)
        : 2_500;
  if (
    !options.fresh &&
    cached &&
    Date.now() - cached.at < cacheTtlMs &&
    (!cached.value.hasOlder || cached.value.turns.length >= limit)
  ) {
    options.signal?.throwIfAborted();
    return cached.value;
  }
  const flightKey = `${cacheKey}:${limit}:${options.timelineLimit ?? "default"}`;
  const existingFlight = inFlightSessionReads.get(flightKey);
  if (existingFlight) return await abortable(existingFlight, options.signal);

  const task = readSessionUncached(connection, hostId, threadId, limit, cacheKey, options).finally(
    () => {
      if (inFlightSessionReads.get(flightKey) === task) {
        inFlightSessionReads.delete(flightKey);
      }
    },
  );
  inFlightSessionReads.set(flightKey, task);
  return await abortable(task, options.signal);
}

async function readSessionUncached(
  connection: HostConnection,
  hostId: string,
  threadId: string,
  limit: number,
  cacheKey: string,
  options: {
    turns?: number;
    live?: boolean;
    timelineLimit?: number;
    fresh?: boolean;
    quiet?: boolean;
    session?: SessionSummary | null;
    signal?: AbortSignal;
  },
): Promise<SessionReadResult> {
  options.signal?.throwIfAborted();
  const startedAt = Date.now();
  let warning: string | null = null;
  const suppliedSummary = options.session ?? null;
  const known = suppliedSummary ?? cachedSummary(hostId, threadId);
  // SSE already owns the thread summary: a fresh transcript poll must not pay
  // another thread/read on every tick. An API `fresh=1` without a supplied
  // summary still refreshes metadata.
  let session =
    suppliedSummary ? { ...suppliedSummary } : !options.fresh && known ? { ...known } : null;
  let rolloutPath = session?.rolloutPath ?? "";

  // The header arrives first on the SSE path, so it is not read twice. A
  // desktop-owned thread is often not loaded in the private app-server, where
  // thread/read fails with "thread not loaded"; the list summary and the
  // rollout timeline are enough to keep the console readable.
  if (!session) {
    try {
      const read = await connection.request<{ thread?: unknown }>(
        "thread/read",
        { threadId },
        20_000,
        options.signal,
      );
      options.signal?.throwIfAborted();
      session = mapThread(read?.thread);
      rolloutPath = session.rolloutPath ?? "";
      rememberSummary(hostId, threadId, session);
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason ?? error;
      warning = (error as Error).message;
      if (!session) {
        session = known ? { ...known } : {
          id: threadId,
          title: "Untitled session",
          cwd: null,
          nativeProjectId: null,
          projectId: null,
          source: null,
          updatedAt: null,
          createdAt: null,
          status: "unknown",
          model: null,
          reasoningEffort: null,
          preview: null,
          liveOwner: null,
          ownership: "unknown",
          rolloutPath: null,
        };
      }
      rolloutPath = session.rolloutPath ?? "";
    }
  }

  if (!rolloutPath && connection.host.config.kind === "local") {
    const discovered = findLocalRolloutPath(connection.host.config.codexHome, threadId);
    if (discovered) {
      rolloutPath = discovered;
      session.rolloutPath = discovered;
    }
  }

  // The rollout file is the fastest source: the cache stats it in one hop and
  // parses only appended records, while thread/timeline/list re-scans the
  // whole thread inside the app-server (11s on long threads).
  let mapped: TranscriptTurn[] = [];
  let source = "empty";
  let version: string | undefined;
  let usage: SessionUsage | null = null;
  let hasOlder = false;
  if (rolloutPath) {
    try {
      const loaded = await loadRollout(connection, hostId, threadId, rolloutPath, {
        turns: limit,
        cwd: session.cwd,
        signal: options.signal,
      });
      options.signal?.throwIfAborted();
      version = loaded.version;
      usage = loaded.usage;
      hasOlder = loaded.hasOlder || loaded.turns.length > limit;
      if (loaded.running) session.status = "running";
      else if (session.status === "running") session.status = "idle";
      mapped = loaded.turns.slice(-limit).map((turn) => ({
        id: turn.id,
        status: turn.status,
        startedAt: turn.startedAt,
        completedAt: turn.completedAt,
        durationMs:
          turn.startedAt && turn.completedAt
            ? Math.max(0, turn.completedAt - turn.startedAt)
            : null,
        ...(turn.inputTokens !== null && turn.inputTokens > 0
          ? { inputTokens: turn.inputTokens }
          : {}),
        ...(turn.cachedInputTokens !== null && turn.cachedInputTokens >= 0
          ? { cachedInputTokens: turn.cachedInputTokens }
          : {}),
        ...(turn.cacheHitRate !== null ? { cacheHitRate: turn.cacheHitRate } : {}),
        ...(turn.outputTokens !== null && turn.outputTokens > 0
          ? { outputTokens: turn.outputTokens }
          : {}),
        ...(turn.tokensPerSecond !== null && turn.tokensPerSecond > 0
          ? { tokensPerSecond: turn.tokensPerSecond }
          : {}),
        items: turn.items,
        error: null,
      }));
      if (mapped.length) source = "rollout";
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason ?? error;
      warning = warning ?? (error as Error).message;
    }
  }

  if (mapped.length === 0) {
    source = "timeline";
    const timeline = await connection
      .request<{
        data?: Array<{
          type?: string;
          turnId?: string;
          item?: unknown;
          status?: string;
          error?: unknown;
          startedAt?: unknown;
          completedAt?: unknown;
          durationMs?: unknown;
        }>;
      }>(
        "thread/timeline/list",
        { threadId, limit: options.timelineLimit ?? Math.min(Math.max(limit * 50, 1000), 4000) },
        20_000,
        options.signal,
      )
      .catch(() => null);
    options.signal?.throwIfAborted();

    const turnOrder: string[] = [];
    const seenTurns = new Set<string>();
    const itemsByTurn = new Map<string, unknown[]>();
    const metaByTurn = new Map<
      string,
      {
        status?: string;
        startedAt?: number | null;
        completedAt?: number | null;
        durationMs?: number | null;
        error?: string | null;
      }
    >();
    for (const entry of timeline?.data ?? []) {
      const turnId = String(entry?.turnId ?? "");
      if (!turnId) continue;
      if (!seenTurns.has(turnId)) {
        seenTurns.add(turnId);
        turnOrder.push(turnId);
      }
      if (entry.type === "item" && entry.item) {
        const bucket = itemsByTurn.get(turnId) ?? [];
        bucket.push(entry.item);
        itemsByTurn.set(turnId, bucket);
        continue;
      }
      if (entry.type === "turnStarted" || entry.type === "turnCompleted") {
        const meta = metaByTurn.get(turnId) ?? {};
        if (entry.type === "turnStarted") meta.startedAt = normalizeEpoch(entry.startedAt);
        else {
          meta.status = String(entry.status ?? "completed");
          meta.completedAt = normalizeEpoch(entry.completedAt);
          meta.durationMs = Number.isFinite(Number(entry.durationMs))
            ? Number(entry.durationMs)
            : null;
          const failure = entry.error as Record<string, unknown> | undefined;
          meta.error = entry.error ? String(failure?.message ?? entry.error) : null;
          if (entry.startedAt) meta.startedAt = normalizeEpoch(entry.startedAt);
        }
        metaByTurn.set(turnId, meta);
      }
    }

    mapped = turnOrder.map((id) => {
      const items = withoutHarnessContext(itemsByTurn.get(id) ?? []);
      const meta = metaByTurn.get(id) ?? {};
      const first = items[0] as Record<string, unknown> | undefined;
      const startedAt =
        meta.startedAt ?? normalizeEpoch(first?.startedAtMs) ?? normalizeEpoch(first?.completedAtMs);
      return {
        id,
        status: meta.status ?? "completed",
        startedAt,
        completedAt: meta.completedAt ?? null,
        durationMs: meta.durationMs ?? null,
        items: pairToolCalls(items.map((item) => mapItem(item, hostId, session.cwd))),
        error: meta.error ?? null,
      };
    });

    if (mapped.length === 0) {
      try {
        const turns = await connection.request<{ data?: unknown[] }>(
          "thread/turns/list",
          { threadId, limit, sortDirection: "desc", itemsView: "summary" },
          8_000,
          options.signal,
        );
        options.signal?.throwIfAborted();
        mapped = (turns.data ?? []).map((turn) => mapTurn(turn, hostId, session.cwd)).reverse();
        if (mapped.length) source = "turns";
      } catch (error) {
        if (options.signal?.aborted) throw options.signal.reason ?? error;
        warning = "transcript unavailable for this thread";
      }
    }
  }

  const newest = mapped.at(-1);
  if (newest && /inprogress|running|active/i.test(newest.status)) session.status = "running";
  if (source !== "rollout") {
    version = computeNonRolloutVersion(source, session, mapped);
  }

  // rolloutCache logs only an actual parse; a cached or quiet unchanged poll stays silent unless slow.
  const elapsedMs = Date.now() - startedAt;
  if (source !== "rollout" && (!options.quiet || elapsedMs >= 1500)) {
    process.stdout.write(
      `[session] ${threadId.slice(0, 8)} source=${source} turns=${mapped.length} ` +
        `items=${mapped.reduce((total, turn) => total + turn.items.length, 0)} ` +
        `${elapsedMs}ms\n`,
    );
  }

  updateSummaryActivity(
    hostId,
    threadId,
    newest
      ? Math.max(
          Number(newest.completedAt ?? 0),
          Number(newest.startedAt ?? 0),
        )
      : null,
    mapped.at(-1)?.status ?? null,
  );

  const value: SessionReadResult = {
    session,
    turns: mapped,
    nextCursor: null,
    warning,
    ...(hasOlder ? { hasOlder: true } : {}),
    version,
    usage,
  };
  rememberSession(cacheKey, { at: Date.now(), value, version });
  options.signal?.throwIfAborted();
  return value;
}

async function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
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

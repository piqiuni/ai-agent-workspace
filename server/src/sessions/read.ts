import { withoutHarnessContext } from "../chatProjection.js";
import { loadRollout } from "../rolloutCache.js";
import type { HostConnection } from "../rpc/host-connection.js";
import {
  cachedSession,
  cachedSummary,
  getSessionCacheEntry,
  rememberSession,
  rememberSummary,
  updateSummaryLastTurnStatus,
} from "./cache.js";
import { pairToolCalls } from "./toolItems.js";
import { mapItem, mapThread, mapTurn, normalizeEpoch } from "./transcript.js";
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
  );
  const rows = Array.isArray(result?.data) ? result.data : [];
  const sessions = rows.map(mapThread).filter((session) => session.id);
  for (const session of sessions) {
    const known = cachedSession(connection.host.id, session.id);
    session.lastTurnStatus = known?.turns.at(-1)?.status ?? null;
    rememberSummary(connection.host.id, session.id, session);
  }
  if (connection.host.config.kind !== "agent") {
    try {
      const loaded = await connection.request<{ data?: unknown[] }>(
        "thread/loaded/list",
        {},
        options.ownershipTimeoutMs ?? 10_000,
      );
      const loadedIds = new Set((loaded.data ?? []).map((id) => String(id)));
      for (const session of sessions) {
        if (loadedIds.has(session.id)) {
          session.liveOwner = "hub";
          session.ownership = "hub-owned";
        }
      }
    } catch {
      /* the loaded list is only an ownership hint */
    }
  }
  return { sessions, nextCursor: result?.nextCursor ?? null };
}

/** File mentions for the composer. The app-server owns the workspace index, so
 * this works for ssh and agent hosts without a second copy of the repo here. */
export async function searchFiles(
  connection: HostConnection,
  roots: string[],
  query: string,
  limit = 40,
): Promise<FileHit[]> {
  const cleaned = roots.filter(Boolean);
  if (cleaned.length === 0) return [];
  const result = await connection.request<{ files?: unknown[] }>(
    "fuzzyFileSearch",
    { query, roots: cleaned, limit: Math.min(Math.max(limit, 1), 100) },
    12_000,
  );
  const hits: FileHit[] = [];
  for (const entry of result.files ?? []) {
    const record = (entry ?? {}) as Record<string, unknown>;
    const path = typeof record.path === "string" ? record.path : "";
    if (!path) continue;
    if (/(^|\/)\.git(\/|$)/.test(path) || /(^|\/)node_modules(\/|$)/.test(path)) continue;
    hits.push({
      path,
      root: typeof record.root === "string" ? record.root : cleaned[0]!,
      name: typeof record.file_name === "string" ? record.file_name : path.split("/").pop() ?? path,
    });
    if (hits.length >= limit) break;
  }
  return hits;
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
    session?: SessionSummary | null;
  } = {},
): Promise<SessionReadResult> {
  const startedAt = Date.now();
  const cacheKey = `${hostId}:${threadId}`;
  const cached = getSessionCacheEntry(cacheKey);
  if (!options.fresh && cached && Date.now() - cached.at < (options.live ? 2500 : 60_000)) {
    return cached.value;
  }

  const limit = Math.min(Math.max(Number(options.turns || 20), 1), 100);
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
      const read = await connection.request<{ thread?: unknown }>("thread/read", { threadId }, 20_000);
      session = mapThread(read?.thread);
      rolloutPath = session.rolloutPath ?? "";
      rememberSummary(hostId, threadId, session);
    } catch (error) {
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

  // The rollout file is the fastest source: the cache stats it in one hop and
  // parses only appended records, while thread/timeline/list re-scans the
  // whole thread inside the app-server (11s on long threads).
  let mapped: TranscriptTurn[] = [];
  let source = "empty";
  let version: string | undefined;
  let usage: SessionUsage | null = null;
  if (rolloutPath) {
    try {
      const loaded = await loadRollout(connection, hostId, threadId, rolloutPath, {
        turns: limit,
        cwd: session.cwd,
      });
      version = loaded.version;
      usage = loaded.usage;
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
        items: turn.items,
        error: null,
      }));
      if (mapped.length) source = "rollout";
    } catch (error) {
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
        { threadId, limit: options.timelineLimit ?? Math.max(limit * 250, 1500) },
        20_000,
      )
      .catch(() => null);

    const turnOrder: string[] = [];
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
      if (!turnOrder.includes(turnId)) turnOrder.push(turnId);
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
        );
        mapped = (turns.data ?? []).map((turn) => mapTurn(turn, hostId, session.cwd)).reverse();
        if (mapped.length) source = "turns";
      } catch {
        warning = "transcript unavailable for this thread";
      }
    }
  }

  const newest = mapped.at(-1);
  if (newest && /inprogress|running|active/i.test(newest.status)) session.status = "running";
  // Timeline has no rollout revision; SSE must fall back to signature dedupe.
  if (source !== "rollout") version = undefined;

  // rolloutCache logs only an actual parse; a cached poll stays quiet.
  if (source !== "rollout") {
    process.stdout.write(
      `[session] ${threadId.slice(0, 8)} source=${source} turns=${mapped.length} ` +
        `items=${mapped.reduce((total, turn) => total + turn.items.length, 0)} ` +
        `${Date.now() - startedAt}ms\n`,
    );
  }

  updateSummaryLastTurnStatus(hostId, threadId, mapped.at(-1)?.status ?? null);

  const value: SessionReadResult = {
    session,
    turns: mapped,
    nextCursor: null,
    warning,
    version,
    usage,
  };
  rememberSession(cacheKey, { at: Date.now(), value, version });
  return value;
}

import { BoundedCache } from "./boundedCache.js";
import { db } from "./db/core.js";
import { pruneRolloutCache, rolloutCacheStats } from "./rolloutCache.js";

/**
 * Daemon-side memory reclamation budgets and periodic pruning loop.
 * Evicts cached transcripts, diffs, and registered auxiliary caches belonging
 * to archived workspaces, archived conversations, closed agents, or expired
 * idle entries while strictly preserving active/in-flight sessions.
 */
export interface MemoryReclaimBudgets {
  maxCachedDiffs: number;
  maxCachedDiffBytes: number;
  staleEntryTtlMs: number;
  pruneIntervalMs: number;
  maxGzipCacheEntries: number;
  maxGzipCacheBytes: number;
}

export const DEFAULT_MEMORY_RECLAIM_BUDGETS: MemoryReclaimBudgets = {
  maxCachedDiffs: 64,
  maxCachedDiffBytes: 16 * 1024 * 1024,
  staleEntryTtlMs: 30 * 60 * 1000,
  pruneIntervalMs: 5 * 60 * 1000,
  maxGzipCacheEntries: 128,
  maxGzipCacheBytes: 32 * 1024 * 1024,
};

export interface MemoryReclaimContext {
  now: number;
  archivedWorkspaceIds: Set<string>;
  /** Normalized cwd/worktree paths exclusively owned by archived workspaces. */
  archivedWorkspaceCwds: Set<string>;
  /** `${hostId}:${id}` or bare conversation IDs marked archived. */
  archivedSessionKeys: Set<string>;
  /** `${hostId}:${threadId}` keys actively open or with a running turn. */
  activeSessionKeys: Set<string>;
  closedAgentIds: Set<string>;
}

export interface MemoryReclaimTargetResult {
  evicted: number;
  remaining: number;
  bytes?: number;
}

export interface MemoryReclaimTarget {
  id: string;
  prune(context: MemoryReclaimContext, budgets: MemoryReclaimBudgets): MemoryReclaimTargetResult;
  stats(): { entries: number; bytes?: number };
}

export interface CachedDiffEntry {
  key: string;
  diff: string;
  byteLength: number;
  workspaceId: string | null;
  cwd: string | null;
  hostId: string | null;
  sessionId: string | null;
  agentId: string | null;
  lastAccessAt: number;
}

export interface MemoryReclaimRunResult {
  at: number;
  totalEvicted: number;
  byTarget: Record<string, MemoryReclaimTargetResult>;
}

export interface MemoryReclaimStats {
  runs: number;
  lastRunAt: number | null;
  lastEvicted: number;
  totalEvicted: number;
  rssBytes: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
  budgets: MemoryReclaimBudgets;
  caches: Record<string, { entries: number; bytes?: number }>;
}

function normalizeCwd(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!trimmed) return null;
  return /^[A-Za-z]:/.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

function matchesArchivedSession(
  context: MemoryReclaimContext,
  hostId: string | null,
  sessionId: string | null,
): boolean {
  if (!sessionId) return false;
  if (hostId && context.archivedSessionKeys.has(`${hostId}:${sessionId}`)) return true;
  return context.archivedSessionKeys.has(sessionId);
}

function matchesActiveSession(
  context: MemoryReclaimContext,
  hostId: string | null,
  sessionId: string | null,
): boolean {
  if (!sessionId) return false;
  if (hostId && context.activeSessionKeys.has(`${hostId}:${sessionId}`)) return true;
  return context.activeSessionKeys.has(sessionId);
}

function matchesArchivedWorkspace(
  context: MemoryReclaimContext,
  workspaceId: string | null,
  cwd: string | null,
): boolean {
  if (workspaceId && context.archivedWorkspaceIds.has(workspaceId)) return true;
  const normalized = normalizeCwd(cwd);
  return Boolean(normalized && context.archivedWorkspaceCwds.has(normalized));
}

export class ReclaimableDiffCache {
  private readonly cache: BoundedCache<string, CachedDiffEntry>;

  constructor(
    maxEntries = DEFAULT_MEMORY_RECLAIM_BUDGETS.maxCachedDiffs,
    maxBytes = DEFAULT_MEMORY_RECLAIM_BUDGETS.maxCachedDiffBytes,
  ) {
    this.cache = new BoundedCache<string, CachedDiffEntry>({
      maxEntries,
      maxBytes,
      sizeOf: (entry) => entry.byteLength,
    });
  }

  set(input: {
    key: string;
    diff: string;
    workspaceId?: string | null;
    cwd?: string | null;
    hostId?: string | null;
    sessionId?: string | null;
    agentId?: string | null;
    now?: number;
  }): void {
    const entry: CachedDiffEntry = {
      key: input.key,
      diff: input.diff,
      byteLength: Buffer.byteLength(input.diff, "utf8"),
      workspaceId: input.workspaceId ?? null,
      cwd: input.cwd ?? null,
      hostId: input.hostId ?? null,
      sessionId: input.sessionId ?? null,
      agentId: input.agentId ?? null,
      lastAccessAt: input.now ?? Date.now(),
    };
    this.cache.set(input.key, entry);
  }

  get(key: string, now = Date.now()): string | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    entry.lastAccessAt = now;
    return entry.diff;
  }

  has(key: string): boolean {
    return this.cache.has(key);
  }

  delete(key: string): boolean {
    return this.cache.delete(key);
  }

  clear(): void {
    this.cache.clear();
  }

  stats(): { entries: number; bytes: number } {
    return { entries: this.cache.size, bytes: this.cache.byteSize };
  }

  prune(
    context: MemoryReclaimContext,
    budgets: MemoryReclaimBudgets,
  ): MemoryReclaimTargetResult {
    let evicted = 0;
    for (const key of this.cache.keys()) {
      const entry = this.cache.get(key);
      if (!entry) continue;
      if (matchesActiveSession(context, entry.hostId, entry.sessionId)) continue;

      const archivedWorkspace = matchesArchivedWorkspace(
        context,
        entry.workspaceId,
        entry.cwd,
      );
      const archivedSession = matchesArchivedSession(
        context,
        entry.hostId,
        entry.sessionId,
      );
      const closedAgent = Boolean(
        entry.agentId && context.closedAgentIds.has(entry.agentId),
      );
      const expired =
        budgets.staleEntryTtlMs > 0 &&
        context.now - entry.lastAccessAt > budgets.staleEntryTtlMs;

      if (archivedWorkspace || archivedSession || closedAgent || expired) {
        this.cache.delete(key);
        evicted += 1;
      }
    }
    return { evicted, remaining: this.cache.size, bytes: this.cache.byteSize };
  }
}

export const daemonDiffCache = new ReclaimableDiffCache();

const extraTargets = new Map<string, MemoryReclaimTarget>();

export function registerMemoryReclaimTarget(target: MemoryReclaimTarget): () => void {
  extraTargets.set(target.id, target);
  return () => {
    if (extraTargets.get(target.id) === target) {
      extraTargets.delete(target.id);
    }
  };
}

let activeBudgets: MemoryReclaimBudgets = { ...DEFAULT_MEMORY_RECLAIM_BUDGETS };
let activeSessionProvider: (() => Iterable<string>) | null = null;
let closedAgentProvider: (() => Iterable<string>) | null = null;
let reclaimTimer: NodeJS.Timeout | null = null;

const counters = {
  runs: 0,
  lastRunAt: null as number | null,
  lastEvicted: 0,
  totalEvicted: 0,
};

export function configureMemoryReclaimSources(sources: {
  activeSessionKeys?: () => Iterable<string>;
  closedAgentIds?: () => Iterable<string>;
  budgets?: Partial<MemoryReclaimBudgets>;
}): void {
  if (sources.activeSessionKeys) activeSessionProvider = sources.activeSessionKeys;
  if (sources.closedAgentIds) closedAgentProvider = sources.closedAgentIds;
  if (sources.budgets) activeBudgets = { ...activeBudgets, ...sources.budgets };
}

export function loadDefaultReclaimContext(now = Date.now()): MemoryReclaimContext {
  const archivedWorkspaceIds = new Set<string>();
  const activeCwds = new Set<string>();
  const archivedCwdCandidates = new Set<string>();
  const archivedSessionKeys = new Set<string>();
  const activeSessionKeys = new Set<string>();
  const closedAgentIds = new Set<string>();

  try {
    const rows = db
      .prepare("SELECT id, project_cwd, worktree_path, archived FROM task_workspaces")
      .all() as Array<{
      id: string;
      project_cwd: string | null;
      worktree_path: string | null;
      archived: number;
    }>;
    for (const row of rows) {
      const worktree = normalizeCwd(row.worktree_path);
      const projectCwd = normalizeCwd(row.project_cwd);
      if (Number(row.archived) === 1) {
        archivedWorkspaceIds.add(String(row.id));
        if (worktree) archivedCwdCandidates.add(worktree);
        if (projectCwd) archivedCwdCandidates.add(projectCwd);
      } else {
        if (worktree) activeCwds.add(worktree);
        if (projectCwd) activeCwds.add(projectCwd);
      }
    }
  } catch {
    /* table unavailable during minimal bootstrap */
  }

  const archivedWorkspaceCwds = new Set<string>();
  for (const candidate of archivedCwdCandidates) {
    if (!activeCwds.has(candidate)) archivedWorkspaceCwds.add(candidate);
  }

  try {
    const rows = db
      .prepare(
        "SELECT host_id, conversation_id, native_id FROM conversation_state WHERE archived = 1",
      )
      .all() as Array<{
      host_id: string;
      conversation_id: string;
      native_id: string;
    }>;
    for (const row of rows) {
      const hostId = String(row.host_id);
      if (row.conversation_id) {
        archivedSessionKeys.add(`${hostId}:${row.conversation_id}`);
        archivedSessionKeys.add(String(row.conversation_id));
      }
      if (row.native_id) {
        archivedSessionKeys.add(`${hostId}:${row.native_id}`);
      }
    }
  } catch {
    /* table unavailable during minimal bootstrap */
  }

  try {
    const rows = db
      .prepare("SELECT host_id, thread_id FROM turn_activity WHERE status = 'running'")
      .all() as Array<{ host_id: string; thread_id: string }>;
    for (const row of rows) {
      activeSessionKeys.add(`${row.host_id}:${row.thread_id}`);
    }
  } catch {
    /* table unavailable during minimal bootstrap */
  }

  try {
    const rows = db
      .prepare("SELECT id FROM agents WHERE revoked = 1")
      .all() as Array<{ id: string }>;
    for (const row of rows) {
      closedAgentIds.add(String(row.id));
    }
  } catch {
    /* table unavailable during minimal bootstrap */
  }

  if (activeSessionProvider) {
    for (const key of activeSessionProvider()) activeSessionKeys.add(key);
  }
  if (closedAgentProvider) {
    for (const id of closedAgentProvider()) closedAgentIds.add(id);
  }

  return {
    now,
    archivedWorkspaceIds,
    archivedWorkspaceCwds,
    archivedSessionKeys,
    activeSessionKeys,
    closedAgentIds,
  };
}

export function runMemoryReclaim(options: {
  context?: MemoryReclaimContext;
  budgets?: Partial<MemoryReclaimBudgets>;
  diffCache?: ReclaimableDiffCache;
} = {}): MemoryReclaimRunResult {
  const budgets: MemoryReclaimBudgets = {
    ...activeBudgets,
    ...options.budgets,
  };
  const context = options.context ?? loadDefaultReclaimContext();
  const targetDiffCache = options.diffCache ?? daemonDiffCache;

  const rolloutResult = pruneRolloutCache((entry) => {
    if (matchesActiveSession(context, entry.hostId, entry.threadId)) return false;
    if (matchesArchivedSession(context, entry.hostId, entry.threadId)) return true;
    if (matchesArchivedWorkspace(context, null, entry.cwd)) return true;
    return (
      budgets.staleEntryTtlMs > 0 &&
      context.now - entry.lastAccessAt > budgets.staleEntryTtlMs
    );
  });

  const diffResult = targetDiffCache.prune(context, budgets);
  const byTarget: Record<string, MemoryReclaimTargetResult> = {
    rollout: rolloutResult,
    diff: diffResult,
  };
  let totalEvicted = rolloutResult.evicted + diffResult.evicted;

  for (const [id, target] of extraTargets) {
    try {
      const result = target.prune(context, budgets);
      byTarget[id] = result;
      totalEvicted += result.evicted;
    } catch {
      /* individual cache errors must not abort reclamation */
    }
  }

  counters.runs += 1;
  counters.lastRunAt = context.now;
  counters.lastEvicted = totalEvicted;
  counters.totalEvicted += totalEvicted;

  return {
    at: context.now,
    totalEvicted,
    byTarget,
  };
}

export function getMemoryReclaimStats(): MemoryReclaimStats {
  const mem = process.memoryUsage();
  const caches: Record<string, { entries: number; bytes?: number }> = {
    rollout: { entries: rolloutCacheStats().entries },
    diff: daemonDiffCache.stats(),
  };
  for (const [id, target] of extraTargets) {
    caches[id] = target.stats();
  }
  return {
    ...counters,
    rssBytes: mem.rss,
    heapUsedBytes: mem.heapUsed,
    heapTotalBytes: mem.heapTotal,
    budgets: { ...activeBudgets },
    caches,
  };
}

export function startMemoryReclaimLoop(
  options: { intervalMs?: number; budgets?: Partial<MemoryReclaimBudgets> } = {},
): () => void {
  stopMemoryReclaimLoop();
  if (options.budgets) activeBudgets = { ...activeBudgets, ...options.budgets };
  const intervalMs = Math.max(
    10_000,
    Math.trunc(options.intervalMs ?? activeBudgets.pruneIntervalMs),
  );
  reclaimTimer = setInterval(() => {
    try {
      runMemoryReclaim();
    } catch {
      /* periodic reclaim is best-effort */
    }
  }, intervalMs);
  reclaimTimer.unref?.();
  return stopMemoryReclaimLoop;
}

export function stopMemoryReclaimLoop(): void {
  if (!reclaimTimer) return;
  clearInterval(reclaimTimer);
  reclaimTimer = null;
}

export function resetMemoryReclaimStatsForTests(): void {
  counters.runs = 0;
  counters.lastRunAt = null;
  counters.lastEvicted = 0;
  counters.totalEvicted = 0;
}

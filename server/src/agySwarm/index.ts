import crypto from "node:crypto";
import type { HostRow } from "../db.js";
import { agentAgy, agentSessionFor } from "../agents.js";
import { BoundedCache } from "../boundedCache.js";
import { ensureHostEnabled } from "../hostDisabled.js";
import {
  DEFAULT_SWARM_BOARD_LIMIT,
  MAX_BOARD_MESSAGES,
  MAX_SSE_BOARD_DELTA,
  SWARM_CACHE_TTL_MS,
  SWARM_SSE_MIN_INTERVAL_MS,
  type AgySwarmQueryOptions,
  type AgySwarmResponse,
  type AgySwarmSnapshot,
  type AgySwarmSummary,
  type AgySwarmUpdateEvent,
} from "./contracts.js";
import {
  assembleAgySwarmSnapshot,
  collectLocalAgySwarm,
  resolveLocalAgyAppDataDir,
  validateAgyConversationId,
  type RawAgySwarmPayload,
} from "./collector.js";
import { applySwarmUpdateFirewall } from "./firewall.js";

export * from "./contracts.js";
export * from "./firewall.js";
export * from "./collector.js";

export class AgySwarmError extends Error {
  readonly status: number;
  readonly code: "validation_failed" | "upstream_failed";

  constructor(status: number, code: "validation_failed" | "upstream_failed", message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

interface SwarmCacheEntry {
  at: number;
  response: AgySwarmResponse;
}

const swarmCache = new BoundedCache<string, SwarmCacheEntry>({ maxEntries: 128 });

export function clearAgySwarmCache(): void {
  swarmCache.clear();
}

export interface ParsedSwarmQuery {
  sinceSeq: number;
  limit: number;
  includePlan: boolean;
  refresh: boolean;
}

function parseStrictInt(raw: unknown, fallback: number, name: string): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw new AgySwarmError(400, "validation_failed", `${name} must be a non-negative integer`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value)) {
    throw new AgySwarmError(400, "validation_failed", `${name} is out of range`);
  }
  return value;
}

function parseBinaryFlag(raw: unknown, fallback: boolean, name: string): boolean {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const text = String(raw).trim();
  if (text === "1") return true;
  if (text === "0") return false;
  throw new AgySwarmError(400, "validation_failed", `${name} must be '0' or '1'`);
}

export function parseAgySwarmQuery(query: Record<string, unknown>): ParsedSwarmQuery {
  const sinceSeq = parseStrictInt(query.sinceSeq, 0, "sinceSeq");
  const limit = parseStrictInt(query.limit, DEFAULT_SWARM_BOARD_LIMIT, "limit");
  if (limit < 1 || limit > MAX_BOARD_MESSAGES) {
    throw new AgySwarmError(
      400,
      "validation_failed",
      `limit must be between 1 and ${MAX_BOARD_MESSAGES}`,
    );
  }
  const includePlan = parseBinaryFlag(query.includePlan, true, "includePlan");
  const refresh = parseBinaryFlag(query.refresh, false, "refresh");
  return { sinceSeq, limit, includePlan, refresh };
}

export interface CollectAgySwarmDeps {
  localAppDataDir?: string;
  agentFetcher?: (
    userId: string,
    host: HostRow,
    conversationId: string,
    options: { sinceSeq: number; limit: number; includePlan: boolean },
  ) => Promise<RawAgySwarmPayload>;
}

async function defaultAgentSwarmFetcher(
  userId: string,
  host: HostRow,
  conversationId: string,
  options: { sinceSeq: number; limit: number; includePlan: boolean },
): Promise<RawAgySwarmPayload> {
  const session = agentSessionFor(userId, host.id);
  if (!session) {
    throw new AgySwarmError(502, "upstream_failed", "the agent is not connected");
  }
  try {
    const raw = (await agentAgy(
      session,
      host.id,
      "swarm",
      {
        conversationId,
        sinceSeq: options.sinceSeq,
        limit: options.limit,
        includePlan: options.includePlan,
      },
      15_000,
    )) as RawAgySwarmPayload | null | undefined;
    if (!raw || typeof raw !== "object") return { exists: false };
    return raw;
  } catch (error) {
    if (error instanceof AgySwarmError) throw error;
    throw new AgySwarmError(502, "upstream_failed", (error as Error).message);
  }
}

export async function getAgySwarmSnapshot(
  userId: string,
  host: HostRow,
  rawConversationId: string,
  options: AgySwarmQueryOptions = {},
  deps: CollectAgySwarmDeps = {},
): Promise<AgySwarmResponse> {
  ensureHostEnabled(host.config);

  let conversationId: string;
  try {
    conversationId = validateAgyConversationId(rawConversationId);
  } catch {
    throw new AgySwarmError(400, "validation_failed", "invalid AGY conversation id");
  }

  const sinceSeq = Math.max(0, Math.floor(options.sinceSeq ?? 0));
  const limit = Math.min(
    Math.max(1, Math.floor(options.limit ?? DEFAULT_SWARM_BOARD_LIMIT)),
    MAX_BOARD_MESSAGES,
  );
  const includePlan = options.includePlan !== false;
  const refresh = options.refresh === true;

  const cacheKey = `${userId}:${host.id}:${conversationId}:${sinceSeq}:${limit}:${includePlan ? 1 : 0}`;
  const cached = swarmCache.get(cacheKey);
  if (!refresh && cached && Date.now() - cached.at < SWARM_CACHE_TTL_MS) {
    return cached.response;
  }

  let response: AgySwarmResponse;
  if (host.config.kind === "agent") {
    const fetcher = deps.agentFetcher ?? defaultAgentSwarmFetcher;
    const raw = await fetcher(userId, host, conversationId, {
      sinceSeq,
      limit,
      includePlan,
    });
    response = assembleAgySwarmSnapshot(conversationId, raw, {
      sinceSeq,
      limit,
      includePlan,
    });
  } else if (host.config.kind === "local") {
    const appDataDir = deps.localAppDataDir ?? resolveLocalAgyAppDataDir();
    response = await collectLocalAgySwarm(appDataDir, conversationId, {
      sinceSeq,
      limit,
      includePlan,
    });
  } else {
    response = { swarm: null, warning: null };
  }

  swarmCache.set(cacheKey, { at: Date.now(), response });
  return response;
}

export async function getLocalAgySwarmSummary(
  rawConversationId: string,
  appDataDir = resolveLocalAgyAppDataDir(),
): Promise<AgySwarmSummary | null> {
  try {
    const conversationId = validateAgyConversationId(rawConversationId);
    const result = await collectLocalAgySwarm(appDataDir, conversationId, {
      sinceSeq: 0,
      limit: 1,
      includePlan: true,
    });
    return result.swarm?.summary ?? null;
  } catch {
    return null;
  }
}

function shortHash(value: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 12);
}

export function computeSwarmRevision(snapshot: AgySwarmSnapshot): string {
  const membersHash = shortHash({
    title: snapshot.summary.title,
    members: snapshot.members,
  });
  const planHash = snapshot.plan ? shortHash(snapshot.plan) : "0";
  return `${snapshot.board.headSeq}:${membersHash}:${snapshot.plan?.updatedAt ?? 0}:${planHash}`;
}

export function buildSwarmUpdateEvent(
  previous: AgySwarmSnapshot | null,
  next: AgySwarmSnapshot,
): AgySwarmUpdateEvent {
  const revision = computeSwarmRevision(next);
  if (!previous) {
    const rawMessages = next.board.messages;
    const boardDelta =
      rawMessages.length > MAX_SSE_BOARD_DELTA
        ? rawMessages.slice(-MAX_SSE_BOARD_DELTA)
        : rawMessages;
    return applySwarmUpdateFirewall({
      conversationId: next.conversationId,
      revision,
      summary: next.summary,
      members: next.members,
      plan: next.plan,
      boardDelta,
      truncated: next.truncated || rawMessages.length > MAX_SSE_BOARD_DELTA,
      updatedAt: next.summary.updatedAt ?? next.collectedAt,
    });
  }

  const prevHead = previous.board.headSeq;
  const deltaMessages = next.board.messages.filter((msg) => msg.seq > prevHead);
  const membersChanged = shortHash(previous.members) !== shortHash(next.members);
  const planChanged = shortHash(previous.plan) !== shortHash(next.plan);
  const clippedDelta =
    deltaMessages.length > MAX_SSE_BOARD_DELTA
      ? deltaMessages.slice(-MAX_SSE_BOARD_DELTA)
      : deltaMessages;
  const firstDelta = clippedDelta[0];
  const missedOlderDelta =
    deltaMessages.length > MAX_SSE_BOARD_DELTA ||
    (firstDelta !== undefined && firstDelta.seq > prevHead + 1);

  return applySwarmUpdateFirewall({
    conversationId: next.conversationId,
    revision,
    summary: next.summary,
    ...(membersChanged ? { members: next.members } : {}),
    ...(planChanged ? { plan: next.plan } : {}),
    ...(clippedDelta.length > 0 ? { boardDelta: clippedDelta } : {}),
    truncated: next.truncated || missedOlderDelta,
    updatedAt: next.summary.updatedAt ?? next.collectedAt,
  });
}

export interface StartAgySwarmStreamOptions {
  userId: string;
  host: HostRow;
  conversationId: string;
  send: (event: "swarm_update", data: AgySwarmUpdateEvent) => void;
  pollIntervalMs?: number;
  minEmitIntervalMs?: number;
  deps?: CollectAgySwarmDeps;
  fetchSnapshot?: (options: AgySwarmQueryOptions) => Promise<AgySwarmResponse>;
}

export function startAgySwarmStream(options: StartAgySwarmStreamOptions): () => void {
  const minEmitIntervalMs = Math.max(0, options.minEmitIntervalMs ?? SWARM_SSE_MIN_INTERVAL_MS);
  const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? Math.max(1_000, minEmitIntervalMs));
  let closed = false;
  let timer: NodeJS.Timeout | null = null;
  let lastSnapshot: AgySwarmSnapshot | null = null;
  let lastRevision: string | null = null;
  let lastEmittedAt = 0;

  const fetchNext = (query: AgySwarmQueryOptions): Promise<AgySwarmResponse> => {
    if (options.fetchSnapshot) return options.fetchSnapshot(query);
    return getAgySwarmSnapshot(
      options.userId,
      options.host,
      options.conversationId,
      query,
      options.deps,
    );
  };

  const scheduleNext = (): void => {
    if (closed) return;
    timer = setTimeout(() => {
      timer = null;
      void pollOnce();
    }, pollIntervalMs);
    timer.unref?.();
  };

  const pollOnce = async (): Promise<void> => {
    if (closed) return;
    try {
      const result = await fetchNext({
        sinceSeq: 0,
        limit: MAX_SSE_BOARD_DELTA + 1,
        includePlan: true,
        refresh: true,
      });
      if (closed) return;
      const next = result.swarm;
      if (next) {
        const nextRevision = computeSwarmRevision(next);
        const now = Date.now();
        if (!lastSnapshot) {
          const payload = buildSwarmUpdateEvent(null, next);
          lastSnapshot = next;
          lastRevision = nextRevision;
          lastEmittedAt = now;
          options.send("swarm_update", payload);
        } else if (nextRevision !== lastRevision && now - lastEmittedAt >= minEmitIntervalMs) {
          const payload = buildSwarmUpdateEvent(lastSnapshot, next);
          lastSnapshot = next;
          lastRevision = nextRevision;
          lastEmittedAt = now;
          options.send("swarm_update", payload);
        }
      }
    } catch {
      /* fail soft: swarm observation must never interrupt the primary AGY SSE stream */
    }
    scheduleNext();
  };

  void pollOnce();

  return () => {
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
}

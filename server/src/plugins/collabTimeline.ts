import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { agySessionId } from "../agy.js";
import {
  collectLocalAgySwarm,
  resolveLocalAgyAppDataDir,
  validateAgyConversationId,
} from "../agySwarm/collector.js";
import { clipSwarmText, redactSwarmText } from "../agySwarm/firewall.js";
import { listDelegationDispatchIntents, type DelegationDispatchIntentRow } from "../db/delegations/dispatchIntents.js";
import { listDelegations, type DelegationRow } from "../db/delegations/plans.js";
import { listDelegationReviews, type DelegationReviewRow } from "../db/delegations/reviews.js";
import { listHosts, type HostRow } from "../db/hosts.js";
import { parseWorkerResult, WORKER_RESULT_VERSION } from "../delegationWorkerResult.js";
import { parseWorkerMeta } from "../delegationWorkerSnapshot.js";
import { listCodexWorkerRuns, type CodexWorkerRun } from "../delegationWorkerStore.js";

/**
 * ADR 0025 §2 & ADR 0017: Strictly read-only multi-source collaboration timeline
 * ("CollabRoom"). Aggregates:
 *   1. AGY native Swarm Board messages (#seq),
 *   2. Normalized Codex Worker summaries (worker-result-v1 fields only, never raw stdout),
 *   3. Delegation lifecycle events (planned, dispatch confirmation, review states).
 *
 * Permanently read-only: never sends messages, never auto-forwards output between
 * agents, never mutates Swarm/Worker/Delegation state.
 */

export const COLLAB_TIMELINE_SCHEMA_VERSION = "sovrel-collab-timeline-v1" as const;
export const DEFAULT_TIMELINE_LIMIT = 100;
export const MAX_TIMELINE_LIMIT = 200;
export const MAX_TIMELINE_SUMMARY_CHARS = 512;
export const MAX_TIMELINE_TITLE_CHARS = 120;
export const MAX_TIMELINE_ACTOR_CHARS = 64;
export const MAX_TIMELINE_BYTES = 131_072;
const MAX_LOCAL_SWARM_CONVERSATIONS = 32;
const MAX_MESSAGES_PER_SWARM = 30;

export const COLLAB_TIMELINE_SOURCES = [
  "agy-swarm",
  "codex-worker",
  "delegation",
] as const;
export type CollabTimelineSource = (typeof COLLAB_TIMELINE_SOURCES)[number];
export type CollabTimelineSourceFilter = "all" | CollabTimelineSource;
export type CollabTimelineOrder = "desc" | "asc";

export interface CollabTimelineEntry {
  id: string;
  source: CollabTimelineSource;
  timestamp: number;
  hostId: string | null;
  hostName: string | null;
  sessionId: string | null;
  actor: string;
  title: string;
  summary: string;
  status: string;
  seq: number | null;
  mentions: string[];
  changedFilesCount: number | null;
  tokensUsed: number | null;
  delegationId: string | null;
  executionId: string | null;
  truncated: boolean;
}

export interface CollabTimelineCounts {
  all: number;
  "agy-swarm": number;
  "codex-worker": number;
  delegation: number;
}

export interface CollabTimelineResponse {
  schemaVersion: typeof COLLAB_TIMELINE_SCHEMA_VERSION;
  readOnly: true;
  order: CollabTimelineOrder;
  limit: number;
  totalMatched: number;
  truncated: boolean;
  counts: CollabTimelineCounts;
  items: CollabTimelineEntry[];
  generatedAt: number;
}

export interface CollabTimelineQuery {
  source: CollabTimelineSourceFilter;
  hostId: string | null;
  order: CollabTimelineOrder;
  limit: number;
}

export class CollabTimelineError extends Error {
  readonly status: number;
  readonly code: "validation_failed";

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.code = "validation_failed";
  }
}

export interface CollectCollabTimelineDeps {
  localAgyAppDataDir?: string;
  now?: number;
  listHosts?: (userId: string) => HostRow[];
  listDelegations?: (userId: string) => DelegationRow[];
  listDispatchIntents?: (userId: string) => DelegationDispatchIntentRow[];
  listReviews?: (userId: string) => DelegationReviewRow[];
  listWorkers?: (userId: string, limit?: number) => CodexWorkerRun[];
}

const EXTRA_SECRET_COOKIE_RE =
  /\b(Cookie|Set-Cookie)\s*:\s*(?:[A-Za-z0-9_.-]+=[^\s;'"`)\]}]{1,256}(?:;\s*)?)+/gi;
const EXTRA_SESSION_COOKIE_RE = /\bch_session=[A-Za-z0-9._~+/=-]{6,}/gi;
const EXTRA_SSH_PUBKEY_RE =
  /\b(?:ssh-rsa|ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521))\s+[A-Za-z0-9+/=]{16,}/g;

export function redactCollabText(value: string): string {
  if (!value) return "";
  let text = redactSwarmText(value);
  text = text.replace(EXTRA_SECRET_COOKIE_RE, "$1:[REDACTED]");
  text = text.replace(EXTRA_SESSION_COOKIE_RE, "ch_session=[REDACTED]");
  text = text.replace(EXTRA_SSH_PUBKEY_RE, "[REDACTED]");
  return text;
}

function sanitizeBounded(
  value: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  const redacted = redactCollabText(value).replace(/\s+/g, " ").trim();
  return clipSwarmText(redacted, maxChars);
}

export function parseCollabTimelineQuery(
  query: Record<string, unknown>,
): CollabTimelineQuery {
  const rawSource =
    query.source === undefined || query.source === null || query.source === ""
      ? "all"
      : String(query.source).trim();
  if (
    rawSource !== "all" &&
    rawSource !== "agy-swarm" &&
    rawSource !== "codex-worker" &&
    rawSource !== "delegation"
  ) {
    throw new CollabTimelineError(
      400,
      'source must be one of "all", "agy-swarm", "codex-worker", or "delegation"',
    );
  }

  const rawOrder =
    query.order === undefined || query.order === null || query.order === ""
      ? "desc"
      : String(query.order).trim();
  if (rawOrder !== "desc" && rawOrder !== "asc") {
    throw new CollabTimelineError(400, 'order must be "desc" or "asc"');
  }

  let limit = DEFAULT_TIMELINE_LIMIT;
  if (query.limit !== undefined && query.limit !== null && query.limit !== "") {
    const text = String(query.limit).trim();
    if (!/^\d+$/.test(text)) {
      throw new CollabTimelineError(400, "limit must be a positive integer");
    }
    const parsed = Number(text);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_TIMELINE_LIMIT) {
      throw new CollabTimelineError(
        400,
        `limit must be between 1 and ${MAX_TIMELINE_LIMIT}`,
      );
    }
    limit = parsed;
  }

  const rawHostId =
    typeof query.hostId === "string" && query.hostId.trim().length > 0
      ? query.hostId.trim()
      : null;
  if (rawHostId && (rawHostId.length > 128 || /[\u0000-\u001f]/.test(rawHostId))) {
    throw new CollabTimelineError(400, "hostId is invalid");
  }

  return {
    source: rawSource,
    hostId: rawHostId,
    order: rawOrder,
    limit,
  };
}

function isInsideRoot(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

async function listLocalSwarmConversationIds(appDataDir: string): Promise<string[]> {
  const brainDir = path.resolve(appDataDir, "brain");
  let brainRealRoot: string;
  try {
    const lstat = await fsp.lstat(brainDir);
    if (lstat.isSymbolicLink() || !lstat.isDirectory()) return [];
    brainRealRoot = await fsp.realpath(brainDir);
  } catch {
    return [];
  }

  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(brainRealRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const candidates: Array<{ id: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    let cid: string;
    try {
      cid = validateAgyConversationId(entry.name);
    } catch {
      continue;
    }
    const swarmDir = path.join(brainRealRoot, entry.name, ".system_generated", "swarm");
    try {
      const realSwarmDir = await fsp.realpath(swarmDir);
      if (!isInsideRoot(brainRealRoot, realSwarmDir)) continue;
      const stat = await fsp.stat(realSwarmDir);
      if (!stat.isDirectory()) continue;
      candidates.push({ id: cid, mtimeMs: stat.mtimeMs });
    } catch {
      continue;
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates.slice(0, MAX_LOCAL_SWARM_CONVERSATIONS).map((item) => item.id);
}

async function collectAgySwarmEntries(
  appDataDir: string,
  localHost: HostRow | null,
): Promise<CollabTimelineEntry[]> {
  const conversationIds = await listLocalSwarmConversationIds(appDataDir);
  if (conversationIds.length === 0) return [];

  const results = await Promise.allSettled(
    conversationIds.map((cid) =>
      collectLocalAgySwarm(appDataDir, cid, {
        sinceSeq: 0,
        limit: MAX_MESSAGES_PER_SWARM,
        includePlan: false,
      }),
    ),
  );

  const entries: CollabTimelineEntry[] = [];
  for (const settled of results) {
    if (settled.status !== "fulfilled") continue;
    const snapshot = settled.value.swarm;
    if (!snapshot) continue;
    const fallbackTs = snapshot.summary.updatedAt ?? snapshot.collectedAt;
    const rawTitle = snapshot.summary.title ?? `AGY Swarm (${snapshot.conversationId.slice(0, 8)})`;
    const title = sanitizeBounded(rawTitle, MAX_TIMELINE_TITLE_CHARS);

    for (const msg of snapshot.board.messages) {
      const summary = sanitizeBounded(msg.text, MAX_TIMELINE_SUMMARY_CHARS);
      const actor = sanitizeBounded(msg.agent || "unknown", MAX_TIMELINE_ACTOR_CHARS);
      entries.push({
        id: `agy-swarm:${snapshot.conversationId}:${msg.seq}`,
        source: "agy-swarm",
        timestamp: msg.timestamp ?? fallbackTs,
        hostId: localHost?.id ?? null,
        hostName: localHost?.config.name ?? "Local",
        sessionId: agySessionId(snapshot.conversationId),
        actor: actor.text || "unknown",
        title: title.text,
        summary: summary.text,
        status: msg.kind,
        seq: msg.seq,
        mentions: msg.mentions.slice(0, 12),
        changedFilesCount: null,
        tokensUsed: null,
        delegationId: null,
        executionId: null,
        truncated: msg.truncated || summary.truncated || title.truncated,
      });
    }
  }

  return entries;
}

function extractNormalizedWorkerSummary(run: CodexWorkerRun): {
  summary: string;
  changedFilesCount: number;
  tokensUsed: number | null;
} {
  const meta = parseWorkerMeta(run);
  const rawSummary = typeof run.result?.summary === "string" ? run.result.summary : "";
  const parsedDoc =
    rawSummary.startsWith(WORKER_RESULT_VERSION) ? parseWorkerResult(rawSummary) : null;

  const summarySource =
    parsedDoc?.summary ??
    (rawSummary && !rawSummary.startsWith(WORKER_RESULT_VERSION) ? rawSummary : null) ??
    parsedDoc?.failureReason ??
    run.result?.error ??
    run.error ??
    `Codex Worker ${run.state}`;

  const changedFilesCount =
    parsedDoc?.changedFiles.length ??
    meta?.worktree?.changedFiles.length ??
    (Array.isArray(run.result?.changedFiles) ? run.result.changedFiles.length : 0);

  const tokensUsed = parsedDoc?.tokensUsed ?? meta?.tokensUsed ?? null;

  return {
    summary: summarySource,
    changedFilesCount,
    tokensUsed,
  };
}

function collectCodexWorkerEntries(
  workers: CodexWorkerRun[],
  delegationsById: Map<string, DelegationRow>,
  hostNameById: Map<string, string>,
): CollabTimelineEntry[] {
  const entries: CollabTimelineEntry[] = [];
  for (const run of workers) {
    const plan = delegationsById.get(run.delegationId) ?? null;
    const normalized = extractNormalizedWorkerSummary(run);
    const jumpHostId = plan?.sourceHostId ?? run.hostId;
    const jumpSessionId = plan?.sourceSessionId ?? null;
    const titleRaw = plan?.taskPrompt || `Codex Worker ${run.executionId.slice(0, 8)}`;
    const title = sanitizeBounded(titleRaw, MAX_TIMELINE_TITLE_CHARS);
    const summary = sanitizeBounded(normalized.summary, MAX_TIMELINE_SUMMARY_CHARS);

    entries.push({
      id: `codex-worker:${run.executionId}`,
      source: "codex-worker",
      timestamp: run.endedAt ?? run.updatedAt ?? run.createdAt,
      hostId: jumpHostId,
      hostName: hostNameById.get(jumpHostId) ?? null,
      sessionId: jumpSessionId,
      actor: "codex-worker",
      title: title.text,
      summary: summary.text,
      status: run.state,
      seq: null,
      mentions: [],
      changedFilesCount: normalized.changedFilesCount,
      tokensUsed: normalized.tokensUsed,
      delegationId: run.delegationId,
      executionId: run.executionId,
      truncated: summary.truncated || title.truncated,
    });
  }
  return entries;
}

function collectDelegationEntries(
  delegations: DelegationRow[],
  intents: DelegationDispatchIntentRow[],
  reviews: DelegationReviewRow[],
  delegationsById: Map<string, DelegationRow>,
  hostNameById: Map<string, string>,
): CollabTimelineEntry[] {
  const entries: CollabTimelineEntry[] = [];

  for (const plan of delegations) {
    const jumpHostId = plan.sourceHostId ?? plan.targetHostId;
    const title = sanitizeBounded(
      plan.taskPrompt || `Delegation ${plan.id.slice(0, 8)}`,
      MAX_TIMELINE_TITLE_CHARS,
    );
    const summary = sanitizeBounded(
      `Delegation (${plan.targetProviderId}, ${plan.permission}) · ${plan.status}`,
      MAX_TIMELINE_SUMMARY_CHARS,
    );
    const actor = sanitizeBounded(
      plan.sourceAgentName || "delegation",
      MAX_TIMELINE_ACTOR_CHARS,
    );

    entries.push({
      id: `delegation:plan:${plan.id}`,
      source: "delegation",
      timestamp: plan.updatedAt ?? plan.createdAt,
      hostId: jumpHostId,
      hostName: hostNameById.get(jumpHostId) ?? null,
      sessionId: plan.sourceSessionId,
      actor: actor.text || "delegation",
      title: title.text,
      summary: summary.text,
      status: plan.status,
      seq: null,
      mentions: [],
      changedFilesCount: null,
      tokensUsed: null,
      delegationId: plan.id,
      executionId: null,
      truncated: title.truncated || summary.truncated,
    });
  }

  for (const intent of intents) {
    const plan = delegationsById.get(intent.delegationId) ?? null;
    const jumpHostId = plan?.sourceHostId ?? plan?.targetHostId ?? null;
    const title = sanitizeBounded(
      plan?.taskPrompt || `Dispatch intent ${intent.delegationId.slice(0, 8)}`,
      MAX_TIMELINE_TITLE_CHARS,
    );
    const blockerNote =
      intent.blockers.length > 0 ? ` (${intent.blockers.slice(0, 3).join(", ")})` : "";
    const summary = sanitizeBounded(
      `Human dispatch intent ${intent.status}${blockerNote}`,
      MAX_TIMELINE_SUMMARY_CHARS,
    );
    entries.push({
      id: `delegation:dispatch:${intent.delegationId}:${intent.status}`,
      source: "delegation",
      timestamp: intent.confirmedAt ?? intent.canceledAt ?? intent.updatedAt,
      hostId: jumpHostId,
      hostName: jumpHostId ? (hostNameById.get(jumpHostId) ?? null) : null,
      sessionId: plan?.sourceSessionId ?? null,
      actor: "dispatch-gate",
      title: title.text,
      summary: summary.text,
      status: intent.status,
      seq: null,
      mentions: [],
      changedFilesCount: null,
      tokensUsed: null,
      delegationId: intent.delegationId,
      executionId: null,
      truncated: title.truncated || summary.truncated,
    });
  }

  for (const review of reviews) {
    const primaryPlan =
      review.planIds.map((pid) => delegationsById.get(pid)).find(Boolean) ?? null;
    const jumpHostId = primaryPlan?.sourceHostId ?? primaryPlan?.targetHostId ?? null;
    const title = sanitizeBounded(
      `Review ${review.id.slice(0, 8)} (${review.planIds.length} plans, max ${review.maxRounds} rounds)`,
      MAX_TIMELINE_TITLE_CHARS,
    );
    const summary = sanitizeBounded(
      `Round review ${review.status}`,
      MAX_TIMELINE_SUMMARY_CHARS,
    );
    const actor = sanitizeBounded(
      review.aggregationAgentName || "review-controller",
      MAX_TIMELINE_ACTOR_CHARS,
    );
    entries.push({
      id: `delegation:review:${review.id}`,
      source: "delegation",
      timestamp: review.confirmedAt ?? review.canceledAt ?? review.updatedAt,
      hostId: jumpHostId,
      hostName: jumpHostId ? (hostNameById.get(jumpHostId) ?? null) : null,
      sessionId: primaryPlan?.sourceSessionId ?? null,
      actor: actor.text || "review-controller",
      title: title.text,
      summary: summary.text,
      status: review.status,
      seq: null,
      mentions: [],
      changedFilesCount: null,
      tokensUsed: null,
      delegationId: primaryPlan?.id ?? null,
      executionId: null,
      truncated: title.truncated || summary.truncated,
    });
  }

  return entries;
}

function utf8Bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

export async function collectCollabTimeline(
  userId: string,
  query: CollabTimelineQuery,
  deps: CollectCollabTimelineDeps = {},
): Promise<CollabTimelineResponse> {
  const generatedAt = deps.now ?? Date.now();
  const hosts = (deps.listHosts ?? listHosts)(userId);
  const hostNameById = new Map<string, string>();
  let localHost: HostRow | null = null;
  for (const host of hosts) {
    hostNameById.set(host.id, host.config.name);
    if (!localHost && host.config.kind === "local" && host.config.enabled !== false) {
      localHost = host;
    }
  }

  const delegations = (deps.listDelegations ?? listDelegations)(userId);
  const intents = (deps.listDispatchIntents ?? listDelegationDispatchIntents)(userId);
  const reviews = (deps.listReviews ?? listDelegationReviews)(userId);
  const workers = (deps.listWorkers ?? listCodexWorkerRuns)(userId, 100);

  const delegationsById = new Map<string, DelegationRow>();
  for (const plan of delegations) delegationsById.set(plan.id, plan);

  const appDataDir = deps.localAgyAppDataDir ?? resolveLocalAgyAppDataDir();
  const swarmEntries = await collectAgySwarmEntries(appDataDir, localHost);
  const workerEntries = collectCodexWorkerEntries(workers, delegationsById, hostNameById);
  const delegationEntries = collectDelegationEntries(
    delegations,
    intents,
    reviews,
    delegationsById,
    hostNameById,
  );

  let combined = [...swarmEntries, ...workerEntries, ...delegationEntries];
  if (query.hostId) {
    combined = combined.filter((entry) => entry.hostId === query.hostId);
  }

  const counts: CollabTimelineCounts = {
    all: combined.length,
    "agy-swarm": 0,
    "codex-worker": 0,
    delegation: 0,
  };
  for (const entry of combined) {
    counts[entry.source] += 1;
  }

  const filtered =
    query.source === "all"
      ? combined
      : combined.filter((entry) => entry.source === query.source);

  filtered.sort((a, b) => {
    if (a.timestamp !== b.timestamp) {
      return query.order === "desc" ? b.timestamp - a.timestamp : a.timestamp - b.timestamp;
    }
    const seqA = a.seq ?? 0;
    const seqB = b.seq ?? 0;
    if (seqA !== seqB) {
      return query.order === "desc" ? seqB - seqA : seqA - seqB;
    }
    return a.id.localeCompare(b.id);
  });

  const totalMatched = filtered.length;
  let truncated = totalMatched > query.limit;
  const items = filtered.slice(0, query.limit);

  const response: CollabTimelineResponse = {
    schemaVersion: COLLAB_TIMELINE_SCHEMA_VERSION,
    readOnly: true,
    order: query.order,
    limit: query.limit,
    totalMatched,
    truncated,
    counts,
    items,
    generatedAt,
  };

  while (response.items.length > 0 && utf8Bytes(response) > MAX_TIMELINE_BYTES) {
    response.items.pop();
    response.truncated = true;
  }

  return response;
}

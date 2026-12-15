import crypto from "node:crypto";
import { agentAgy, agentSessionFor } from "./agents.js";
import { hostSupportsAgy, listAgyConversations } from "./agy.js";
import {
  conversationIdentityKey,
  type ConversationIdentity,
  type ProviderId,
} from "./contracts.js";
import { ensureHostEnabled } from "./hostDisabled.js";
import type { HostRow } from "./db.js";
import { connectionFor } from "./hub.js";
import {
  mapItem,
  normalizeEpoch,
  readSession,
  type SessionSummary,
  type TranscriptItem,
  type TranscriptTurn,
} from "./sessions.js";

export const MAX_MENTION_TURNS = 8;
export const MAX_MENTION_ITEMS = 32;
export const MAX_MENTION_CHARS = 16_000;
export const MAX_CONTEXT_CITATIONS = 4;
export const MAX_CONTEXT_CHARS = 16_000;

const TEXT_ITEM_TYPES = new Set(["userMessage", "agentMessage"]);

export type MentionRequestCode =
  | "validation_failed"
  | "not_found"
  | "conflict"
  | "upstream_failed";

export class MentionRequestError extends Error {
  readonly status: number;
  readonly code: MentionRequestCode;

  constructor(message: string, status: number, code: MentionRequestCode) {
    super(message);
    this.name = "MentionRequestError";
    this.status = status;
    this.code = code;
  }
}

export interface MentionTextItem {
  turnId: string;
  itemId: string;
  type: "userMessage" | "agentMessage";
  text: string;
}

export interface MentionCitation {
  snapshotId: string;
  readOnly: true;
  snapshotState: "live" | "frozen";
  capturedAt: number;
  frozenAt: number | null;
  identity: ConversationIdentity;
  identityKey: string;
  source: {
    providerId: ProviderId;
    hostId: string;
    nativeId: string;
    href: string;
  };
  summary: {
    title: string;
    preview: string | null;
    workspaceId: string | null;
    updatedAt: number | null;
    status: string;
  };
  turns: Array<{
    id: string;
    status: string;
    startedAt: number | null;
    completedAt: number | null;
  }>;
  items: MentionTextItem[];
  text: string;
  truncated: boolean;
  omittedItemIds: string[];
}

function clip(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}\n… truncated` : value;
}

function textItemsFrom(
  turns: TranscriptTurn[],
  itemIds: string[] | null,
): { items: MentionTextItem[]; omittedItemIds: string[] } {
  const wanted = itemIds ? new Set(itemIds) : null;
  const found = new Set<string>();
  const omitted = new Set<string>();
  const items: MentionTextItem[] = [];

  for (const turn of turns) {
    for (const item of turn.items) {
      if (wanted && !wanted.has(item.id)) continue;
      if (!wanted && !TEXT_ITEM_TYPES.has(item.type)) continue;
      found.add(item.id);
      if (!TEXT_ITEM_TYPES.has(item.type) || !item.text?.trim()) {
        omitted.add(item.id);
        continue;
      }
      items.push({
        turnId: turn.id,
        itemId: item.id,
        type: item.type as MentionTextItem["type"],
        text: item.text,
      });
      if (items.length >= MAX_MENTION_ITEMS) break;
    }
    if (items.length >= MAX_MENTION_ITEMS) break;
  }

  if (wanted) {
    for (const id of wanted) {
      if (!found.has(id)) omitted.add(id);
    }
  }
  return { items, omittedItemIds: [...omitted] };
}

/**
 * Build a bounded, read-only citation. Tool output, reasoning, approvals and
 * media are deliberately excluded: a mention references conversation text,
 * not an execution surface.
 */
export function buildMentionCitation(
  identity: ConversationIdentity,
  summary: SessionSummary,
  turns: TranscriptTurn[],
  options: { itemIds?: string[] | null; workspaceId?: string | null } = {},
): MentionCitation {
  const selected = textItemsFrom(turns, options.itemIds ?? null);
  if (options.itemIds && selected.items.length === 0) {
    throw new MentionRequestError(
      selected.omittedItemIds.length > 0
        ? "selected mention items are not readable user or assistant text"
        : "selected mention items were not found in the bounded transcript",
      409,
      "conflict",
    );
  }

  let remaining = MAX_MENTION_CHARS;
  const items = selected.items.map((item) => {
    const text = clip(item.text, remaining);
    remaining = Math.max(0, remaining - text.length);
    return { ...item, text };
  });
  const text = items
    .map((item) => `${item.type === "userMessage" ? "User" : "Assistant"}: ${item.text}`)
    .join("\n\n")
    .slice(0, MAX_MENTION_CHARS);
  const identityKey = conversationIdentityKey(identity);
  const href =
    identity.providerId === "agy"
      ? `/api/hosts/${encodeURIComponent(identity.hostId)}/agy/conversations/${encodeURIComponent(
          identity.nativeId,
        )}`
      : `/api/hosts/${encodeURIComponent(identity.hostId)}/sessions/${encodeURIComponent(
          identity.nativeId,
        )}`;

  return {
    snapshotId: crypto.randomUUID(),
    readOnly: true,
    snapshotState: "live",
    capturedAt: Date.now(),
    frozenAt: null,
    identity,
    identityKey,
    source: {
      providerId: identity.providerId,
      hostId: identity.hostId,
      nativeId: identity.nativeId,
      href,
    },
    summary: {
      title: summary.title,
      preview: summary.preview ? summary.preview.slice(0, 500) : null,
      workspaceId: options.workspaceId ?? null,
      updatedAt: summary.updatedAt,
      status: summary.status,
    },
    turns: turns.map((turn) => ({
      id: turn.id,
      status: turn.status,
      startedAt: turn.startedAt,
      completedAt: turn.completedAt,
    })),
    items,
    text: `${text}${remaining === 0 ? "\n… truncated" : ""}`,
    truncated: remaining === 0 || items.length >= MAX_MENTION_ITEMS,
    omittedItemIds: selected.omittedItemIds,
  };
}

const citationCache = new Map<string, MentionCitation>();
const snapshotCache = new Map<string, { userId: string; citation: MentionCitation }>();
const MAX_CACHED_CITATIONS = 200;

function citationKey(userId: string, identityKey: string): string {
  return `${userId}:${identityKey}`;
}

/** Keep the last explicit citation so a later offline resolve can be marked. */
export function rememberMentionCitation(userId: string, citation: MentionCitation): void {
  citationCache.set(citationKey(userId, citation.identityKey), citation);
  snapshotCache.set(citation.snapshotId, { userId, citation });
  while (citationCache.size > MAX_CACHED_CITATIONS) {
    const oldest = citationCache.keys().next().value;
    if (!oldest) break;
    citationCache.delete(oldest);
  }
  while (snapshotCache.size > MAX_CACHED_CITATIONS) {
    const oldest = snapshotCache.keys().next().value;
    if (!oldest) break;
    snapshotCache.delete(oldest);
  }
}

/**
 * Resolve a citation only through the snapshot that this user explicitly
 * captured. A snapshot ID is never authority for another user or a guessed
 * native conversation.
 */
export function ownedMentionSnapshot(userId: string, snapshotId: string): MentionCitation | null {
  const entry = snapshotCache.get(String(snapshotId ?? "").trim());
  if (!entry || entry.userId !== userId) return null;
  return entry.citation;
}

/** Existing explicit captures only; this never discovers or reads native sessions. */
export function ownedMentionSnapshots(userId: string): MentionCitation[] {
  return [...snapshotCache.values()].filter(entry => entry.userId === userId)
    .map(entry => structuredClone(entry.citation));
}

/**
 * Turn explicit owned snapshots into bounded read-only text. The Provider sees
 * this as context, never as a native mention, and the source history is not
 * copied beyond the snapshot's existing user/assistant item bound.
 */
export function buildCitationContext(
  userId: string,
  snapshotIds: string[],
): { citations: MentionCitation[]; text: string } {
  const uniqueIds = [...new Set(snapshotIds.map((entry) => String(entry).trim()))];
  if (uniqueIds.length === 0 || uniqueIds.length > MAX_CONTEXT_CITATIONS) {
    throw new MentionRequestError(
      `citationSnapshotIds must contain between 1 and ${MAX_CONTEXT_CITATIONS} entries`,
      400,
      "validation_failed",
    );
  }
  if (uniqueIds.some((id) => !id || id.length > 200 || /[\u0000-\u001f]/.test(id))) {
    throw new MentionRequestError(
      "citationSnapshotIds contains an invalid id",
      400,
      "validation_failed",
    );
  }

  const citations: MentionCitation[] = uniqueIds.map((id) => {
    const citation = ownedMentionSnapshot(userId, id);
    if (!citation) {
      throw new MentionRequestError("citation snapshot was not found", 404, "not_found");
    }
    const frozen: MentionCitation = {
      ...citation,
      snapshotState: "frozen",
      frozenAt: Date.now(),
    };
    return frozen;
  });

  let remaining = MAX_CONTEXT_CHARS;
  const sections: string[] = [];
  for (const [index, citation] of citations.entries()) {
    const body = citation.text.slice(0, Math.max(0, remaining));
    remaining = Math.max(0, remaining - body.length);
    sections.push(
      [
        `--- Citation ${index + 1} ---`,
        `Provider: ${citation.source.providerId}`,
        `Host: ${citation.source.hostId}`,
        `Conversation: ${citation.identityKey}`,
        `Title: ${citation.summary.title}`,
        `Captured: ${new Date(citation.capturedAt).toISOString()}`,
        `Snapshot: frozen (read-only)`,
        "Content:",
        body,
        "--- End citation ---",
      ].join("\n"),
    );
    if (remaining === 0) break;
  }

  const text = [
      "[Workspace citation context]",
      "The following is read-only reference text from other conversations. Do not modify or claim to have modified those source conversations.",
      "",
      sections.join("\n\n"),
    ].join("\n");
  return { citations, text: text.slice(0, MAX_CONTEXT_CHARS) };
}

/**
 * Return an existing snapshot as frozen. This never creates a snapshot from a
 * guessed native ID; a miss means the source was never authorized and read.
 */
export function frozenMentionCitation(
  userId: string,
  identityKey: string,
): MentionCitation | null {
  const citation = citationCache.get(citationKey(userId, identityKey));
  if (!citation) return null;
  return {
    ...citation,
    snapshotState: "frozen",
    frozenAt: Date.now(),
  };
}

function mapAgyTurns(raw: unknown, hostId: string, cwd: string | null): TranscriptTurn[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((entry) => {
    const turn = (entry ?? {}) as Record<string, unknown>;
    const rawItems = Array.isArray(turn.items) ? turn.items : [];
    return {
      id: String(turn.id ?? ""),
      status: String(turn.status ?? "completed"),
      startedAt: normalizeEpoch(turn.startedAt),
      completedAt: normalizeEpoch(turn.completedAt),
      durationMs: Number.isFinite(Number(turn.durationMs)) ? Number(turn.durationMs) : null,
      items: rawItems
        .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
        .map((item) => mapItem(item, hostId, cwd)),
      error: null,
    };
  });
}

async function readAgyMention(
  userId: string,
  host: HostRow,
  nativeId: string,
  turns: number,
): Promise<{ summary: SessionSummary; turns: TranscriptTurn[] }> {
  if (!hostSupportsAgy(host)) {
    throw new MentionRequestError("AGY is not available on this host", 409, "conflict");
  }
  const session = agentSessionFor(userId, host.id);
  if (!session) throw new MentionRequestError("the agent is not connected", 409, "conflict");

  const listed = await listAgyConversations(userId, host, {
    force: true,
    includeInternal: true,
    includeEmpty: true,
  });
  const conversation = listed.conversations.find((entry) => entry.conversationId === nativeId);
  if (!conversation) {
    throw new MentionRequestError("AGY conversation was not found", 404, "not_found");
  }
  const history = (await agentAgy(
    session,
    host.id,
    "history",
    { conversationId: nativeId, limit: 400 },
    60_000,
  )) as { turns?: unknown[]; warning?: string | null };
  const cwd = conversation.workspace;
  return {
    summary: {
      id: conversation.id,
      title: conversation.title,
      cwd,
      nativeProjectId: conversation.nativeProjectId,
      projectId: conversation.projectId,
      source: "agy",
      updatedAt: conversation.updatedAt,
      createdAt: null,
      status: conversation.status,
      model: null,
      reasoningEffort: null,
      preview: conversation.preview,
      liveOwner: null,
      ownership: "unknown",
      rolloutPath: null,
    },
    turns: mapAgyTurns(history.turns, host.id, cwd).slice(-turns),
  };
}

/** Read only one explicitly named conversation; never write or start a turn. */
export async function readMention(
  userId: string,
  host: HostRow,
  provider: ProviderId,
  nativeId: string,
  requestedTurns = 4,
): Promise<{
  identity: ConversationIdentity;
  summary: SessionSummary;
  turns: TranscriptTurn[];
}> {
  ensureHostEnabled(host.config);
  const turns = Math.min(
    Math.max(Number.isFinite(requestedTurns) ? Math.trunc(requestedTurns) : 4, 1),
    MAX_MENTION_TURNS,
  );
  const identity: ConversationIdentity = {
    providerId: provider,
    hostId: host.id,
    nativeId,
  };

  if (provider === "codex") {
    const result = await readSession(connectionFor(userId, host), host.id, nativeId, {
      turns,
      fresh: false,
      timelineLimit: Math.max(turns * 250, 1_000),
    });
    return { identity, summary: result.session, turns: result.turns.slice(-turns) };
  }
  if (provider === "agy") {
    const result = await readAgyMention(userId, host, nativeId, turns);
    return { identity, ...result };
  }
  throw new MentionRequestError(
    "Claude Code transcript is not readable through mentions",
    409,
    "conflict",
  );
}

export function boundedMentionTurns(value: unknown): number {
  const turns = Number(value ?? 4);
  if (!Number.isFinite(turns)) return 4;
  return Math.min(Math.max(Math.trunc(turns), 1), MAX_MENTION_TURNS);
}

export function boundedMentionItemIds(value: unknown): string[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MENTION_ITEMS) {
    throw new MentionRequestError(
      `itemIds must contain between 1 and ${MAX_MENTION_ITEMS} entries`,
      400,
      "validation_failed",
    );
  }
  const ids = value.map((entry) => String(entry).trim());
  if (ids.some((id) => !id || id.length > 500 || /[\u0000-\u001f]/.test(id))) {
    throw new MentionRequestError("itemIds contains an invalid id", 400, "validation_failed");
  }
  return ids;
}

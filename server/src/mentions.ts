import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  conversationIdentityKey,
  PROVIDER_IDS,
  type ConversationIdentity,
  type ProviderId,
} from "./contracts.js";
import { db as coreDb } from "./db/core.js";
import { ensureHostEnabled } from "./hostDisabled.js";
import type { HostRow } from "./db.js";
import type { SessionSummary, TranscriptTurn } from "./sessions.js";
import { isPaseoSessionId } from "./sessions/localPaseoSessions.js";
import { redactSensitiveText } from "./sessions/redaction.js";
import {
  createDefaultTranscriptReader,
  DIRECT_MODEL_ID_PREFIX,
  TranscriptReaderError,
  type UnifiedTranscriptReader,
} from "./sessions/transcriptReader.js";
import { readDirectModelChat } from "./sessions/transcriptReaderAdapters.js";
import {
  MAX_CONTEXT_CHARS,
  MAX_CONTEXT_CITATIONS,
  resolveCitationContextBlock,
} from "./mentions/injectContext.js";
import { defaultMentionSnapshotStore } from "./mentions/store.js";

export { MAX_CONTEXT_CHARS, MAX_CONTEXT_CITATIONS };

export const MENTION_PROVIDER_IDS = [
  "codex",
  "agy",
  "claude-code",
  "paseo",
  "direct-model",
] as const;
export type MentionProviderId = ProviderId | "paseo" | "direct-model";

export interface MentionIdentity {
  providerId: MentionProviderId;
  providerInstanceId?: string | null;
  hostId: string;
  nativeId: string;
}

export function mentionIdentityKey(identity: MentionIdentity): string {
  if ((PROVIDER_IDS as readonly string[]).includes(identity.providerId)) {
    return conversationIdentityKey({
      providerId: identity.providerId as ProviderId,
      providerInstanceId: identity.providerInstanceId,
      hostId: identity.hostId,
      nativeId: identity.nativeId,
    });
  }
  return `conversation:v1:${JSON.stringify([
    identity.providerId,
    identity.providerInstanceId ?? "",
    identity.hostId,
    identity.nativeId,
  ])}`;
}

export const MAX_MENTION_TURNS = 8;
export const MAX_MENTION_ITEMS = 32;
export const MAX_MENTION_CHARS = 16_000;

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
  identity: MentionIdentity;
  identityKey: string;
  source: {
    providerId: MentionProviderId;
    hostId: string;
    hostName?: string | null;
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

function citationHrefFor(identity: MentionIdentity): string {
  if (identity.providerId === "agy") {
    const bare = identity.nativeId.replace(/^agy:/, "");
    return `/api/hosts/${encodeURIComponent(identity.hostId)}/agy/conversations/${encodeURIComponent(bare)}`;
  }
  if (identity.providerId === "claude-code") {
    const bare = identity.nativeId.replace(/^claude:/, "");
    return `/api/hosts/${encodeURIComponent(identity.hostId)}/sessions/claude:${encodeURIComponent(bare)}`;
  }
  if (identity.providerId === "paseo") {
    const canonical = isPaseoSessionId(identity.nativeId)
      ? identity.nativeId
      : `paseo:${identity.nativeId}`;
    return `/api/hosts/${encodeURIComponent(identity.hostId)}/sessions/${encodeURIComponent(canonical)}`;
  }
  if (identity.providerId === "direct-model") {
    const bare = identity.nativeId.startsWith(DIRECT_MODEL_ID_PREFIX)
      ? identity.nativeId.slice(DIRECT_MODEL_ID_PREFIX.length)
      : identity.nativeId.replace(/^dm:/, "");
    return `/api/model-gateway/chats/${encodeURIComponent(bare)}`;
  }
  return `/api/hosts/${encodeURIComponent(identity.hostId)}/sessions/${encodeURIComponent(identity.nativeId)}`;
}

/**
 * Build a bounded, read-only citation. Tool output, reasoning, approvals and
 * media are deliberately excluded: a mention references conversation text,
 * not an execution surface.
 */
export function buildMentionCitation(
  identity: MentionIdentity | ConversationIdentity,
  summary: SessionSummary,
  turns: TranscriptTurn[],
  options: { itemIds?: string[] | null; workspaceId?: string | null; hostName?: string | null } = {},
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
    const scrubbed = redactSensitiveText(item.text);
    const text = clip(scrubbed, remaining);
    remaining = Math.max(0, remaining - text.length);
    return { ...item, text };
  });
  const text = redactSensitiveText(
    items
      .map((item) => `${item.type === "userMessage" ? "User" : "Assistant"}: ${item.text}`)
      .join("\n\n"),
  ).slice(0, MAX_MENTION_CHARS);
  const identityKey = mentionIdentityKey(identity);
  const href = citationHrefFor(identity);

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
      ...(options.hostName ? { hostName: options.hostName } : {}),
      nativeId: identity.nativeId,
      href,
    },
    summary: {
      title: redactSensitiveText(summary.title, 240),
      preview: summary.preview ? redactSensitiveText(summary.preview, 500) : null,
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

/** Persist an explicit citation snapshot in user-scoped SQLite storage. */
export function rememberMentionCitation(userId: string, citation: MentionCitation): void {
  defaultMentionSnapshotStore().remember(userId, citation);
}

/**
 * Resolve a citation only through the snapshot that this user explicitly
 * captured. A snapshot ID is never authority for another user or a guessed
 * native conversation.
 */
export function ownedMentionSnapshot(userId: string, snapshotId: string): MentionCitation | null {
  return defaultMentionSnapshotStore().getOwned(userId, snapshotId);
}

/** Existing explicit captures only; this never discovers or reads native sessions. */
export function ownedMentionSnapshots(userId: string): MentionCitation[] {
  return defaultMentionSnapshotStore().listOwned(userId);
}

/**
 * Turn explicit owned snapshots into bounded, redacted read-only
 * `<conversation-context>` text via the shared context injector.
 */
export function buildCitationContext(
  userId: string,
  snapshotIds: string[],
  options: { maxChars?: number } = {},
): { citations: MentionCitation[]; text: string } {
  return resolveCitationContextBlock(userId, snapshotIds, options);
}

/**
 * Return an existing snapshot as frozen from SQLite. This never creates a
 * snapshot from a guessed native ID; a miss means the source was never
 * authorized and read.
 */
export function frozenMentionCitation(
  userId: string,
  identityKey: string,
): MentionCitation | null {
  return defaultMentionSnapshotStore().getFrozenByIdentity(userId, identityKey);
}

const defaultTranscriptReader = createDefaultTranscriptReader();

function mapReaderErrorToMention(error: unknown): never {
  if (error instanceof TranscriptReaderError) {
    if (error.code === "not_found") {
      throw new MentionRequestError(error.message, 404, "not_found");
    }
    if (error.code === "validation_failed") {
      throw new MentionRequestError(error.message, 400, "validation_failed");
    }
    if (error.code === "host_disabled") {
      throw new Error("host is disabled");
    }
    if (
      error.code === "host_offline" ||
      error.code === "unsupported_host" ||
      error.code === "provider_disabled"
    ) {
      throw new MentionRequestError(error.message, 409, "conflict");
    }
    throw new MentionRequestError(error.message, 502, "upstream_failed");
  }
  throw error;
}

function canonicalMentionSessionId(provider: MentionProviderId, nativeId: string): string {
  if (provider === "paseo" || isPaseoSessionId(nativeId)) {
    return isPaseoSessionId(nativeId) ? nativeId : `paseo:${nativeId}`;
  }
  if (provider === "agy") return nativeId.startsWith("agy:") ? nativeId : `agy:${nativeId}`;
  if (provider === "claude-code") return nativeId.startsWith("claude:") ? nativeId : `claude:${nativeId}`;
  if (provider === "direct-model") {
    if (nativeId.startsWith(DIRECT_MODEL_ID_PREFIX) || nativeId.startsWith("dm:")) return nativeId;
    return `${DIRECT_MODEL_ID_PREFIX}${nativeId}`;
  }
  return nativeId;
}

/** Read only one explicitly named conversation across all providers; never write or start a turn. */
export async function readMention(
  userId: string,
  host: HostRow | null,
  provider: MentionProviderId,
  nativeId: string,
  requestedTurns = 4,
  options: { reader?: UnifiedTranscriptReader; database?: DatabaseSync } = {},
): Promise<{
  identity: MentionIdentity;
  summary: SessionSummary;
  turns: TranscriptTurn[];
}> {
  const turns = Math.min(
    Math.max(Number.isFinite(requestedTurns) ? Math.trunc(requestedTurns) : 4, 1),
    MAX_MENTION_TURNS,
  );
  const hostId = host?.id ?? "gateway";
  const identity: MentionIdentity = {
    providerId: provider,
    hostId,
    nativeId,
  };
  const effectiveProvider: MentionProviderId = isPaseoSessionId(nativeId) ? "paseo" : provider;

  try {
    if (effectiveProvider === "direct-model" && !host) {
      const bareId = nativeId.startsWith(DIRECT_MODEL_ID_PREFIX)
        ? nativeId.slice(DIRECT_MODEL_ID_PREFIX.length)
        : nativeId.replace(/^dm:/, "");
      const raw = readDirectModelChat(options.database ?? coreDb, userId, bareId, turns);
      return {
        identity,
        summary: raw.summary,
        turns: raw.turns.slice(-turns),
      };
    }
    if (!host) {
      throw new MentionRequestError("host not found", 404, "not_found");
    }
    ensureHostEnabled(host.config);
    const reader = options.reader ?? defaultTranscriptReader;
    const sessionId = canonicalMentionSessionId(effectiveProvider, nativeId);
    const result = await reader.readSession(userId, {
      hostId: host.id,
      sessionId,
      provider: effectiveProvider,
      turns,
      fresh: false,
      ...(effectiveProvider === "codex" ? { timelineLimit: Math.max(turns * 250, 1_000) } : {}),
    });
    if (!result.rawSummary) {
      throw new MentionRequestError("conversation summary was unavailable", 502, "upstream_failed");
    }
    return {
      identity,
      summary: result.rawSummary,
      turns: (result.rawTurns ?? []).slice(-turns),
    };
  } catch (error) {
    if (error instanceof MentionRequestError) throw error;
    mapReaderErrorToMention(error);
  }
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

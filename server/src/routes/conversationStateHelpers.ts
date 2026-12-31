import type { ConversationStateRow } from "../db.js";

export interface ParsedConversationStatePatch {
  archived?: boolean;
  lastReadAt?: number;
  customTitle?: string | null;
  markedUnread?: boolean;
  pinned?: boolean;
  tags?: string[];
}

export type ParseConversationStatePatchResult =
  | { ok: true; patch: ParsedConversationStatePatch }
  | { ok: false; error: string };

const MAX_CUSTOM_TITLE_LENGTH = 160;
const MAX_TAG_COUNT = 20;
const MAX_TAG_LENGTH = 32;

export function parseConversationStatePatch(
  body: Record<string, unknown>,
): ParseConversationStatePatchResult {
  const patch: ParsedConversationStatePatch = {};
  let hasAny = false;

  if (body.archived !== undefined) {
    if (typeof body.archived !== "boolean") {
      return { ok: false, error: "archived must be a boolean" };
    }
    patch.archived = body.archived;
    hasAny = true;
  }

  if (body.readThroughAt !== undefined) {
    const value = Number(body.readThroughAt);
    if (!Number.isFinite(value) || value < 0) {
      return { ok: false, error: "readThroughAt is invalid" };
    }
    patch.lastReadAt = Math.min(Math.trunc(value), Date.now() + 60_000);
    hasAny = true;
  }

  if (body.customTitle !== undefined) {
    if (body.customTitle !== null && typeof body.customTitle !== "string") {
      return { ok: false, error: "customTitle must be a string or null" };
    }
    if (typeof body.customTitle === "string") {
      if (/[\u0000-\u001f]/.test(body.customTitle)) {
        return { ok: false, error: "customTitle contains control characters" };
      }
      const trimmed = body.customTitle.trim();
      if (trimmed.length > MAX_CUSTOM_TITLE_LENGTH) {
        return { ok: false, error: "customTitle is too long" };
      }
      patch.customTitle = trimmed || null;
    } else {
      patch.customTitle = null;
    }
    hasAny = true;
  }

  if (body.markedUnread !== undefined) {
    if (typeof body.markedUnread !== "boolean") {
      return { ok: false, error: "markedUnread must be a boolean" };
    }
    patch.markedUnread = body.markedUnread;
    hasAny = true;
  }

  if (body.pinned !== undefined) {
    if (typeof body.pinned !== "boolean") {
      return { ok: false, error: "pinned must be a boolean" };
    }
    patch.pinned = body.pinned;
    hasAny = true;
  }

  if (body.tags !== undefined) {
    if (!Array.isArray(body.tags)) {
      return { ok: false, error: "tags must be an array of strings" };
    }
    if (body.tags.length > MAX_TAG_COUNT) {
      return { ok: false, error: "too many tags" };
    }
    const seen = new Set<string>();
    const normalized: string[] = [];
    for (const item of body.tags) {
      if (typeof item !== "string") {
        return { ok: false, error: "tags must be an array of strings" };
      }
      if (/[\u0000-\u001f]/.test(item)) {
        return { ok: false, error: "tag contains control characters" };
      }
      const trimmed = item.trim();
      if (!trimmed) continue;
      if (trimmed.length > MAX_TAG_LENGTH) {
        return { ok: false, error: "tag is too long" };
      }
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      normalized.push(trimmed);
    }
    patch.tags = normalized;
    hasAny = true;
  }

  if (!hasAny) {
    return { ok: false, error: "conversation state is empty" };
  }

  return { ok: true, patch };
}

export type EphemeralSessionFilter = "exclude" | "only" | "include";

export function parseEphemeralSessionFilter(raw: unknown): EphemeralSessionFilter | null {
  const val = String(raw ?? "exclude").trim();
  if (val === "" || val === "exclude") return "exclude";
  if (val === "only" || val === "include") return val;
  return null;
}

export function matchesEphemeralSessionFilter(
  ephemeral: boolean,
  filter: EphemeralSessionFilter,
): boolean {
  if (filter === "include") return true;
  if (filter === "only") return ephemeral;
  return !ephemeral;
}

export function resolveConversationMetadata(
  rawTitle: string,
  updatedAt: number | null,
  saved: ConversationStateRow | null,
): {
  title: string;
  customTitle: string | null;
  markedUnread: boolean;
  pinned: boolean;
  tags: string[];
  unread: boolean;
  ephemeral: boolean;
  promotedWorkspaceId: string | null;
  promotedProjectId: string | null;
} {
  const customTitle = saved?.customTitle ?? null;
  const markedUnread = saved?.markedUnread ?? false;
  const pinned = saved?.pinned ?? false;
  const tags = saved?.tags ?? [];
  const unread = markedUnread || (updatedAt !== null && updatedAt > (saved?.lastReadAt ?? 0));
  return {
    title: customTitle || rawTitle,
    customTitle,
    markedUnread,
    pinned,
    tags,
    unread,
    ephemeral: saved?.ephemeral ?? false,
    promotedWorkspaceId: saved?.promotedWorkspaceId ?? null,
    promotedProjectId: saved?.promotedProjectId ?? null,
  };
}

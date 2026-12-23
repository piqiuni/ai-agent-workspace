import type { JsonValue } from "@sovrel/mobile-contracts";

import type { MobileSessionTranscriptItem } from "./sessionAdapter.js";
import {
  MOBILE_TRANSCRIPT_INITIAL_ITEMS,
  MOBILE_TRANSCRIPT_PAGE_MAX_BYTES,
} from "./sessionProjection.js";

const PAGE_TOKEN_VERSION = 2;

export function transcriptWindow(
  items: readonly MobileSessionTranscriptItem[],
  sessionId: string,
  end: number,
  epoch: string,
  generation: number,
): {
  readonly items: readonly MobileSessionTranscriptItem[];
  readonly olderPageToken: string | null;
} {
  let start = end;
  let selected: MobileSessionTranscriptItem[] = [];
  for (
    let index = end - 1;
    index >= 0 && selected.length < MOBILE_TRANSCRIPT_INITIAL_ITEMS;
    index -= 1
  ) {
    const candidate = [items[index]!, ...selected];
    const bytes = Buffer.byteLength(
      JSON.stringify({ sessionId, items: candidate, olderPageToken: null }),
      "utf8",
    );
    if (bytes > MOBILE_TRANSCRIPT_PAGE_MAX_BYTES) {
      if (selected.length === 0) {
        selected = candidate;
        start = index;
      }
      break;
    }
    selected = candidate;
    start = index;
  }
  return {
    items: Object.freeze(selected),
    olderPageToken:
      start > 0 && items[start]
        ? encodePageToken(sessionId, epoch, generation, items[start]!.id)
        : null,
  };
}

export function transcriptWindowDeltas(
  previousWindow: readonly MobileSessionTranscriptItem[],
  nextWindow: readonly MobileSessionTranscriptItem[],
  nextAll: readonly MobileSessionTranscriptItem[],
): JsonValue[] {
  const previousById = new Map(previousWindow.map((item) => [item.id, item]));
  const nextById = new Map(nextWindow.map((item) => [item.id, item]));
  const nextAllIds = new Set(nextAll.map((item) => item.id));
  const deltas: JsonValue[] = [];
  for (const item of previousWindow) {
    if (!nextAllIds.has(item.id)) deltas.push({ kind: "item.remove", itemId: item.id });
  }
  const previousSurvivors = previousWindow
    .filter((item) => nextById.has(item.id))
    .map((item) => item.id);
  const nextSurvivors = nextWindow
    .filter((item) => previousById.has(item.id))
    .map((item) => item.id);
  const reordered =
    previousSurvivors.length !== nextSurvivors.length ||
    previousSurvivors.some((id, index) => id !== nextSurvivors[index]);
  const reorderedIds = reordered ? new Set(nextSurvivors) : new Set<string>();
  for (let index = nextWindow.length - 1; index >= 0; index -= 1) {
    const item = nextWindow[index]!;
    const previous = previousById.get(item.id);
    const beforeItemId = nextWindow[index + 1]?.id ?? null;
    if (
      !previous ||
      JSON.stringify(previous) !== JSON.stringify(item) ||
      reorderedIds.has(item.id)
    ) {
      deltas.push({
        kind: "item.upsert",
        item: item as unknown as JsonValue,
        beforeItemId,
      });
    }
  }
  return deltas;
}

export function decodeTranscriptPageToken(
  token: string,
  sessionId: string,
  epoch: string,
  generation: number,
): string | null {
  try {
    const parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as {
      v?: unknown;
      sessionId?: unknown;
      epoch?: unknown;
      generation?: unknown;
      beforeId?: unknown;
    };
    if (
      parsed.v !== PAGE_TOKEN_VERSION ||
      parsed.sessionId !== sessionId ||
      parsed.epoch !== epoch ||
      parsed.generation !== generation ||
      typeof parsed.beforeId !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(parsed.beforeId)
    ) {
      return null;
    }
    return parsed.beforeId;
  } catch {
    return null;
  }
}

function encodePageToken(
  sessionId: string,
  epoch: string,
  generation: number,
  beforeId: string,
): string {
  return Buffer.from(JSON.stringify({
    v: PAGE_TOKEN_VERSION,
    sessionId,
    epoch,
    generation,
    beforeId,
  }), "utf8").toString("base64url");
}

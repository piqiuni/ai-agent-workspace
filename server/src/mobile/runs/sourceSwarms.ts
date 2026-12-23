import type { AgyConversation } from "../../agy.js";
import type { HostRow } from "../../db.js";

export const MAX_CACHED_AGY_SWARMS = 64;
export const MAX_CACHED_AGY_BYTES = 32 * 1024;

export interface CachedAgySource {
  readonly host: HostRow;
  readonly conversations: readonly AgyConversation[];
}

export interface BoundedAgyCandidate {
  readonly host: HostRow;
  readonly conversation: AgyConversation;
}

export interface BoundedAgySelection {
  readonly candidates: readonly BoundedAgyCandidate[];
  readonly omitted: number;
}

export function selectBoundedAgyCandidates(
  sources: readonly CachedAgySource[],
  options: {
    readonly maxCandidates?: number;
    readonly maxBytes?: number;
  } = {},
): BoundedAgySelection {
  const maxCandidates = Math.max(
    1,
    Math.min(MAX_CACHED_AGY_SWARMS, options.maxCandidates ?? MAX_CACHED_AGY_SWARMS),
  );
  const maxBytes = Math.max(
    1,
    Math.min(MAX_CACHED_AGY_BYTES, options.maxBytes ?? MAX_CACHED_AGY_BYTES),
  );
  const candidates: BoundedAgyCandidate[] = [];
  let bytes = 0;
  let omitted = 0;
  for (const source of sources) {
    for (const conversation of source.conversations) {
      if (conversation.internal || conversation.numSteps <= 0) continue;
      const estimated = estimateAgyCandidateBytes(conversation);
      if (candidates.length >= maxCandidates || bytes + estimated > maxBytes) {
        omitted += 1;
        continue;
      }
      candidates.push(Object.freeze({
        host: source.host,
        conversation,
      }));
      bytes += estimated;
    }
  }
  return Object.freeze({
    candidates: Object.freeze(candidates),
    omitted,
  });
}

function estimateAgyCandidateBytes(conversation: AgyConversation): number {
  const workspaces = Array.isArray(conversation.workspaces)
    ? conversation.workspaces.slice(0, 4)
    : [];
  return (
    256 +
    boundedUtf8Bytes(conversation.title, 200) +
    boundedUtf8Bytes(conversation.workspace, 512) +
    workspaces.reduce(
      (total, workspace) => total + boundedUtf8Bytes(workspace, 512),
      0,
    )
  );
}

function boundedUtf8Bytes(value: unknown, maxChars: number): number {
  if (typeof value !== "string" || value.length === 0) return 0;
  return Buffer.byteLength(value.slice(0, maxChars), "utf8");
}

import type { AgyConversation } from "../agy.js";
import { sanitizeAgySwarmSummary } from "./firewall.js";

export const MAX_CACHED_AGY_SWARM_CANDIDATES = 256;

export function selectCachedAgySwarmCandidates(
  conversations: readonly AgyConversation[],
): {
  readonly conversations: readonly AgyConversation[];
  readonly totalCandidates: number;
} {
  const selected: AgyConversation[] = [];
  let totalCandidates = 0;
  for (const conversation of conversations) {
    if (
      conversation.archived !== false ||
      conversation.internal ||
      conversation.numSteps <= 0 ||
      !sanitizeAgySwarmSummary(conversation.swarmSummary)
    ) {
      continue;
    }
    totalCandidates += 1;
    if (selected.length < MAX_CACHED_AGY_SWARM_CANDIDATES) {
      selected.push(conversation);
      continue;
    }
    let oldestIndex = 0;
    let oldestTime = candidateUpdatedAt(selected[0]);
    for (let index = 1; index < selected.length; index += 1) {
      const candidateTime = candidateUpdatedAt(selected[index]);
      if (candidateTime < oldestTime) {
        oldestIndex = index;
        oldestTime = candidateTime;
      }
    }
    if (candidateUpdatedAt(conversation) > oldestTime) {
      selected[oldestIndex] = conversation;
    }
  }
  selected.sort(
    (left, right) =>
      candidateUpdatedAt(right) - candidateUpdatedAt(left) ||
      left.conversationId.localeCompare(right.conversationId),
  );
  return {
    conversations: Object.freeze(selected),
    totalCandidates,
  };
}

function candidateUpdatedAt(conversation: AgyConversation | undefined): number {
  return typeof conversation?.updatedAt === "number" &&
    Number.isFinite(conversation.updatedAt)
    ? conversation.updatedAt
    : -1;
}

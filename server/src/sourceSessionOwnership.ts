import { db } from "./db.js";

/**
 * Persisted evidence that this user previously handled a session on this Host.
 * The capability issuer refuses to invent ownership when none exists; probing
 * the Host itself would turn issuance into a provider read.
 */
const SESSION_EVIDENCE: Array<{ table: string; hostColumn: string; sessionColumn: string }> = [
  { table: "codex_input_ownership", hostColumn: "host_id", sessionColumn: "thread_id" },
  { table: "turn_activity", hostColumn: "host_id", sessionColumn: "thread_id" },
  { table: "turn_failures", hostColumn: "host_id", sessionColumn: "thread_id" },
  { table: "queued_message_intents", hostColumn: "host_id", sessionColumn: "thread_id" },
  { table: "delegations", hostColumn: "source_host_id", sessionColumn: "source_session_id" },
];

export function sourceSessionIsKnown(
  userId: string,
  hostId: string,
  sessionId: string,
): boolean {
  for (const evidence of SESSION_EVIDENCE) {
    const row = db
      .prepare(
        `SELECT 1 AS found FROM ${evidence.table}
         WHERE user_id = ? AND ${evidence.hostColumn} = ? AND ${evidence.sessionColumn} = ?
         LIMIT 1`,
      )
      .get(userId, hostId, sessionId);
    if (row) return true;
  }
  return false;
}

import crypto from "node:crypto";
import { db } from "./core.js";

export const QUEUED_MESSAGE_STATES = ["queued", "delivered", "outcome_unknown"] as const;
export type QueuedMessageState = (typeof QUEUED_MESSAGE_STATES)[number];

export interface QueuedMessageIntentRow {
  id: string;
  userId: string;
  hostId: string;
  threadId: string;
  clientMessageId: string;
  state: QueuedMessageState;
  createdAt: number;
  updatedAt: number;
  deliveredTurnId: string | null;
  expiresAt: number;
}

/**
 * A queue acknowledgement is evidence that the Provider accepted the write,
 * not that the message was processed. Keep the intent only long enough to
 * either observe the draining turn or report a truthful unknown outcome.
 */
const QUEUED_MESSAGE_EVIDENCE_TTL_MS = 24 * 60 * 60 * 1_000;
const QUEUED_MESSAGE_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
const QUEUED_MESSAGE_RETENTION_LIMIT = 1_000;
const QUEUED_MESSAGE_LIST_LIMIT = 1_000;
const IDENTITY_LIMIT = 500;

function validIdentity(value: string): boolean {
  return value.length > 0
    && value.length <= IDENTITY_LIMIT
    && !/[\u0000-\u001f\u007f]/.test(value);
}

function validTimestamp(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function rowToQueuedMessageIntent(row: Record<string, unknown>): QueuedMessageIntentRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    hostId: String(row.host_id),
    threadId: String(row.thread_id),
    clientMessageId: String(row.client_message_id),
    state: String(row.state) as QueuedMessageState,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    deliveredTurnId: row.delivered_turn_id == null ? null : String(row.delivered_turn_id),
    expiresAt: Number(row.expires_at),
  };
}

function pruneQueuedMessageIntents(userId: string, now: number): void {
  db.prepare(
    `DELETE FROM queued_message_intents
     WHERE user_id = ? AND created_at < ?`,
  ).run(userId, now - QUEUED_MESSAGE_RETENTION_MS);
  db.prepare(
    `DELETE FROM queued_message_intents
     WHERE user_id = ?
       AND id NOT IN (
         SELECT id FROM queued_message_intents
         WHERE user_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?
       )`,
  ).run(userId, userId, QUEUED_MESSAGE_RETENTION_LIMIT);
}

/**
 * Record one Provider-acknowledged queue write. Callers must invoke this only
 * after a transport reports success; a lost acknowledgement is not evidence.
 */
export function recordQueuedMessageIntent(input: {
  userId: string;
  hostId: string;
  threadId: string;
  clientMessageId: string;
  at?: number;
}): boolean {
  if (
    !validIdentity(input.userId)
    || !validIdentity(input.hostId)
    || !validIdentity(input.threadId)
    || !validIdentity(input.clientMessageId)
  ) {
    return false;
  }
  const at = input.at ?? Date.now();
  if (!validTimestamp(at)) return false;
  const result = db.prepare(
    `INSERT OR IGNORE INTO queued_message_intents
      (id, user_id, host_id, thread_id, client_message_id, state,
       created_at, updated_at, delivered_turn_id, expires_at)
     VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, NULL, ?)`,
  ).run(
    crypto.randomUUID(),
    input.userId,
    input.hostId,
    input.threadId,
    input.clientMessageId,
    at,
    at,
    at + QUEUED_MESSAGE_EVIDENCE_TTL_MS,
  );
  pruneQueuedMessageIntents(input.userId, at);
  return result.changes > 0;
}

/**
 * The queue is drained into the next turn that starts on the same Host/thread.
 * That is only a delivery heuristic: it says nothing about the turn's outcome.
 * Intents created after this start are not retroactively delivered.
 */
export function markQueuedMessagesDelivered(input: {
  userId: string;
  hostId: string;
  threadId: string;
  turnId: string;
  at: number;
}): number {
  if (
    !validIdentity(input.turnId)
    || !validTimestamp(input.at)
  ) {
    return 0;
  }
  const result = db.prepare(
    `UPDATE queued_message_intents
     SET state = 'delivered', delivered_turn_id = ?, updated_at = ?
     WHERE user_id = ? AND host_id = ? AND thread_id = ?
       AND state = 'queued' AND created_at <= ? AND expires_at > ?`,
  ).run(
    input.turnId,
    input.at,
    input.userId,
    input.hostId,
    input.threadId,
    input.at,
    input.at,
  );
  return Number(result.changes);
}

/**
 * Evidence expiry is a durable transition to `outcome_unknown`. It never
 * becomes failed or succeeded because no Provider result was observed.
 */
export function expireQueuedMessageIntents(userId: string, now = Date.now()): number {
  if (!validIdentity(userId) || !validTimestamp(now)) return 0;
  const result = db.prepare(
    `UPDATE queued_message_intents
     SET state = 'outcome_unknown', updated_at = ?
     WHERE user_id = ? AND state = 'queued' AND expires_at <= ?`,
  ).run(now, userId, now);
  pruneQueuedMessageIntents(userId, now);
  return Number(result.changes);
}

export function listQueuedMessageIntents(
  userId: string,
  options: {
    hostId?: string;
    limit?: number;
    now?: number;
    /**
     * Read-only projections must not expire or prune rows. An elapsed
     * `expires_at` still projects as `outcome_unknown` without persisting a
     * transition.
     */
    readOnly?: boolean;
  } = {},
): QueuedMessageIntentRow[] {
  const now = options.now ?? Date.now();
  if (!options.readOnly) expireQueuedMessageIntents(userId, now);
  const limit = Math.min(
    Math.max(Math.trunc(options.limit ?? 200), 1),
    QUEUED_MESSAGE_LIST_LIMIT,
  );
  const rows = options.hostId
    ? db
        .prepare(
          `SELECT * FROM queued_message_intents
           WHERE user_id = ? AND host_id = ?
           ORDER BY updated_at DESC, id DESC LIMIT ?`,
        )
        .all(userId, options.hostId, limit)
    : db
        .prepare(
          `SELECT * FROM queued_message_intents
           WHERE user_id = ?
           ORDER BY updated_at DESC, id DESC LIMIT ?`,
        )
        .all(userId, limit);
  return (rows as Record<string, unknown>[]).map((row) => {
    const intent = rowToQueuedMessageIntent(row);
    if (
      options.readOnly
      && intent.state === "queued"
      && intent.expiresAt <= now
    ) {
      return { ...intent, state: "outcome_unknown" };
    }
    return intent;
  });
}

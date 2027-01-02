import crypto from "node:crypto";

import { db } from "./core.js";
import {
  getAgentMessage,
  getAgentMessageGeneration,
} from "./agentMessages.js";
import { getHost } from "./hosts.js";
import { isHostDisabled } from "../hostDisabled.js";

export type AgentMessageDispatchPreconditionCode =
  | "dispatch_lease_invalid"
  | "agent_generation_retired"
  | "agent_target_changed";

function inTransaction<T>(work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* preserve the original transaction error */
    }
    throw error;
  }
}

function generationMatchesCurrent(
  userId: string,
  current: NonNullable<ReturnType<typeof getAgentMessage>>,
): boolean {
  const generation = getAgentMessageGeneration(userId, current.agentGeneration);
  return Boolean(
    generation
    && generation.retiredAt === null
    && generation.hostId === current.hostId
    && generation.providerId === current.providerId
    && generation.providerInstanceId === current.providerInstanceId
    && generation.sessionId === current.sessionId,
  );
}

export function acquireAgentMessageDispatchLease(input: {
  userId: string;
  messageId: string;
  at?: number;
}): {
  ok: true;
  token: string;
  hostUpdatedAt: number;
  connectionEpoch: string | null;
} | {
  ok: false;
  code: AgentMessageDispatchPreconditionCode;
  message: string;
} {
  const at = input.at ?? Date.now();
  return inTransaction(() => {
    const current = getAgentMessage(input.userId, input.messageId);
    if (!current || current.receiptState !== "accepted") {
      return {
        ok: false,
        code: "dispatch_lease_invalid",
        message: "message is no longer eligible for a new Provider write",
      };
    }
    const host = getHost(input.userId, current.hostId);
    if (
      !host
      || host.updatedAt !== current.targetHostUpdatedAt
      || isHostDisabled(host.config)
    ) {
      return {
        ok: false,
        code: "agent_target_changed",
        message: "target Host changed or was disabled after target discovery",
      };
    }
    if (!generationMatchesCurrent(input.userId, current)) {
      return {
        ok: false,
        code: "agent_generation_retired",
        message: "target Agent generation was retired before Provider dispatch",
      };
    }
    const token = crypto.randomUUID();
    const updated = db.prepare(
      `UPDATE agent_messages
       SET dispatch_lease_token = ?, dispatch_lease_at = ?, updated_at = ?
       WHERE user_id = ? AND message_id = ? AND receipt_state = 'accepted'
         AND dispatch_lease_token IS NULL`,
    ).run(token, at, at, input.userId, input.messageId);
    if (Number(updated.changes) !== 1) {
      return {
        ok: false,
        code: "dispatch_lease_invalid",
        message: "message dispatch lease could not be acquired",
      };
    }
    return {
      ok: true,
      token,
      hostUpdatedAt: current.targetHostUpdatedAt,
      connectionEpoch: current.connectionEpoch,
    };
  });
}

export function assertAgentMessageDispatchLease(input: {
  userId: string;
  messageId: string;
  token: string;
}): {
  ok: true;
} | {
  ok: false;
  code: AgentMessageDispatchPreconditionCode;
  message: string;
} {
  const current = getAgentMessage(input.userId, input.messageId);
  if (
    !current
    || current.dispatchLeaseToken !== input.token
    || current.dispatchLeaseAt === null
    || (current.receiptState !== "accepted"
      && current.receiptState !== "queued"
      && current.receiptState !== "interrupted")
    || current.settlementState !== null
  ) {
    return {
      ok: false,
      code: "dispatch_lease_invalid",
      message: "message dispatch lease is missing or already settled",
    };
  }
  const host = getHost(input.userId, current.hostId);
  if (
    !host
    || host.updatedAt !== current.targetHostUpdatedAt
    || isHostDisabled(host.config)
  ) {
    return {
      ok: false,
      code: "agent_target_changed",
      message: "target Host changed or was disabled before Provider write",
    };
  }
  if (!generationMatchesCurrent(input.userId, current)) {
    return {
      ok: false,
      code: "agent_generation_retired",
      message: "target Agent generation retired before Provider write",
    };
  }
  return { ok: true };
}

export function clearAgentMessageDispatchLease(
  userId: string,
  messageId: string,
): boolean {
  const result = db.prepare(
    `UPDATE agent_messages
     SET dispatch_lease_token = NULL, dispatch_lease_at = NULL
     WHERE user_id = ? AND message_id = ?`,
  ).run(userId, messageId);
  return Number(result.changes) > 0;
}

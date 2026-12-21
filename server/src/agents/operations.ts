import type { HostConfig } from "../db.js";
import { currentHostProbeLane } from "../hostProbeContext.js";
import { markHostProbeCapacityFenceFailure } from "../hostProbeScheduler.js";
import { ensureHostEnabled } from "../hostDisabled.js";
import {
  agentHasRecentHeartbeat,
  agentCapacityQuarantineFor,
  allocateAgentRequestId,
  assertPendingCapacity,
  getAgentSession,
  hostIdForAlias,
  persistAgentCapacityFence,
  quarantineAgentSession,
  registerAgentCapacityHold,
  sendAgentFrame,
} from "./registry.js";
import type { AgentSession } from "./types.js";

export const AGENT_EXEC_CANCEL_ACK_TIMEOUT_MS = 6_500;

type UnconfirmedCapacityError = Error & {
  code?: string;
  capacityHoldId?: string;
  capacityFencePersisted?: boolean;
  retryCapacityFence?: () => void;
};

function terminationUnconfirmedError(
  reason: string,
  capacityHoldId: string,
): UnconfirmedCapacityError {
  const error = new Error(`agent exec termination unconfirmed: ${reason}`) as UnconfirmedCapacityError;
  error.code = "agent_exec_termination_unconfirmed";
  error.capacityHoldId = capacityHoldId;
  return error;
}

export function isAgentCapacityHoldError(
  error: unknown,
): error is Error & { capacityHoldId?: string; code?: string } {
  if (!error || typeof error !== "object") return false;
  const value = error as { capacityHoldId?: unknown; code?: unknown };
  return (
    typeof value.capacityHoldId === "string" ||
    value.code === "agent_exec_termination_unconfirmed" ||
    value.code === "agent_capacity_quarantined"
  );
}

function assertSessionUsable(session: AgentSession): void {
  if (session.quarantined) throw new Error("agent session is quarantined");
  const capacity = agentCapacityQuarantineFor(session.agentId);
  if (capacity) {
    const error = new Error(
      `agent capacity quarantined: ${capacity.reason}`,
    ) as Error & { code?: string };
    error.code = "agent_capacity_quarantined";
    throw error;
  }
}

export function agentRespond(
  session: AgentSession,
  hostId: string,
  requestId: number | string,
  result: unknown,
): void {
  assertSessionUsable(session);
  if (getAgentSession(session.agentId) !== session || !agentHasRecentHeartbeat(session)) {
    throw new Error("agent link is no longer available");
  }
  const frame = { t: "srvResp", hostId, id: requestId, result };
  if (session.socket) {
    if (session.socket.readyState !== 1) throw new Error("agent socket is not open");
    session.socket.send(JSON.stringify(frame));
  } else {
    if (session.outbox.length >= 500) throw new Error("agent response queue is full");
    session.outbox.push(frame);
  }
}

export async function agentTail(
  session: AgentSession,
  hostId: string,
  path: string,
  bytes: number,
  timeoutMs = 15_000,
): Promise<string> {
  assertSessionUsable(session);
  const id = allocateAgentRequestId();
  assertPendingCapacity(session.tailPending, "tail");
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (session.tailPending.delete(id)) reject(new Error("agent tail timed out"));
    }, timeoutMs);
    session.tailPending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    sendAgentFrame(session, { t: "tail", hostId, id, path, bytes });
  });
}

export async function agentWindow(
  session: AgentSession,
  hostId: string,
  path: string,
  turns: number,
  timeoutMs = 30_000,
): Promise<string> {
  assertSessionUsable(session);
  const id = allocateAgentRequestId();
  assertPendingCapacity(session.tailPending, "window");
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (session.tailPending.delete(id)) reject(new Error("agent window timed out"));
    }, timeoutMs);
    session.tailPending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    sendAgentFrame(session, { t: "window", hostId, id, path, turns });
  });
}

export async function agentExec(
  session: AgentSession,
  hostId: string,
  command: string,
  cwd: string,
  timeoutMs = 125_000,
  signal?: AbortSignal,
  cancelAckTimeoutMs = AGENT_EXEC_CANCEL_ACK_TIMEOUT_MS,
): Promise<unknown> {
  assertSessionUsable(session);
  const lane = currentHostProbeLane();
  if (signal?.aborted) {
    const error = new Error("agent exec cancelled");
    error.name = "AbortError";
    throw error;
  }
  const id = allocateAgentRequestId();
  assertPendingCapacity(session.execPending, "exec");
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelWatchdog: ReturnType<typeof setTimeout> | undefined;
    let cancelling: "abort" | "timeout" | null = null;
    const cancellationError = () => {
      const error = new Error(
        cancelling === "timeout" ? "agent exec timed out" : "agent exec cancelled",
      );
      if (cancelling === "abort") error.name = "AbortError";
      return error;
    };
    const unconfirmedError = (
      reason: string,
      processHandle?: string | null,
    ): Error => {
      if (!session.capacityQuarantineId) {
        quarantineAgentSession(session, reason, processHandle, true);
      }
      const holdId = registerAgentCapacityHold(
        session.agentId,
        String(id),
        reason,
        processHandle,
        true,
      );
      const retryCapacityFence = () => {
        persistAgentCapacityFence(session.agentId, holdId, lane);
      };
      try {
        retryCapacityFence();
      } catch {
        const error = terminationUnconfirmedError(
          `${reason}; durable capacity fence write failed`,
          holdId,
        );
        error.capacityFencePersisted = false;
        error.retryCapacityFence = retryCapacityFence;
        markHostProbeCapacityFenceFailure(error, retryCapacityFence);
        return error;
      }
      return terminationUnconfirmedError(reason, holdId);
    };
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (cancelWatchdog) clearTimeout(cancelWatchdog);
      timer = undefined;
      cancelWatchdog = undefined;
      signal?.removeEventListener("abort", onAbort);
    };
    const requestCancel = (reason: "abort" | "timeout") => {
      if (cancelling || !session.execPending.has(id)) return;
      cancelling = reason;
      cleanup();
      try {
        sendAgentFrame(session, { t: "execCancel", hostId, id });
      } catch {
        session.execPending.delete(id);
        reject(unconfirmedError("failed to send execCancel"));
        return;
      }
      cancelWatchdog = setTimeout(() => {
        if (!session.execPending.has(id)) return;
        quarantineAgentSession(
          session,
          `exec cancel acknowledgement timed out after ${Math.max(1, cancelAckTimeoutMs)}ms`,
          undefined,
          true,
        );
      }, Math.max(1, cancelAckTimeoutMs));
      cancelWatchdog.unref?.();
    };
    const onAbort = () => requestCancel("abort");
    timer = setTimeout(() => {
      requestCancel("timeout");
    }, timeoutMs);
    session.execPending.set(id, {
      resolve: (value) => {
        cleanup();
        if (!cancelling) {
          resolve(value);
          return;
        }
        const reason = "agent returned a generic result without a cancel acknowledgement";
        reject(unconfirmedError(reason));
      },
      reject: (error) => {
        cleanup();
        if (!cancelling) {
          reject(error);
          return;
        }
        const reason =
          session.quarantineReason ??
          "agent disconnected before cancel acknowledgement";
        reject(unconfirmedError(reason));
      },
      cancelAck: (terminated, reason, processHandle) => {
        cleanup();
        if (terminated) {
          reject(cancellationError());
          return;
        }
        const detail = reason || "termination not confirmed";
        reject(unconfirmedError(detail, processHandle));
      },
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      sendAgentFrame(session, { t: "exec", hostId, id, command, cwd });
    } catch (error) {
      session.execPending.delete(id);
      cleanup();
      reject(error);
    }
  });
}

export async function agentAgy(
  session: AgentSession,
  hostId: string,
  op: string,
  params: Record<string, unknown> = {},
  timeoutMs = 60_000,
): Promise<unknown> {
  assertSessionUsable(session);
  const id = allocateAgentRequestId();
  assertPendingCapacity(session.agyPending, "agy");
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (session.agyPending.delete(id)) reject(new Error(`agent agy ${op} timed out`));
    }, timeoutMs);
    session.agyPending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    sendAgentFrame(session, { t: "agy", hostId, id, op, ...params });
  });
}

export async function agentService(
  session: AgentSession,
  hostId: string,
  spec: unknown,
  timeoutMs = 60_000,
): Promise<unknown> {
  assertSessionUsable(session);
  const id = allocateAgentRequestId();
  assertPendingCapacity(session.servicePending, "service");
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (session.servicePending.delete(id)) reject(new Error("agent service timed out"));
    }, timeoutMs);
    session.servicePending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    sendAgentFrame(session, { t: "service", hostId, id, spec });
  });
}

export async function agentTailForConfig(
  config: HostConfig,
  path: string,
  bytes: number,
): Promise<string> {
  ensureHostEnabled(config);
  const session = getAgentSession(String(config.agentId ?? ""));
  if (!session) throw new Error("agent is not connected");
  const hostId = hostIdForAlias(session.agentId, String(config.agentAlias ?? ""));
  return agentTail(session, hostId, path, bytes);
}

export async function agentWindowForConfig(
  config: HostConfig,
  path: string,
  turns: number,
): Promise<string> {
  ensureHostEnabled(config);
  const session = getAgentSession(String(config.agentId ?? ""));
  if (!session) throw new Error("agent is not connected");
  const hostId = hostIdForAlias(session.agentId, String(config.agentAlias ?? ""));
  return agentWindow(session, hostId, path, turns);
}

export async function agentExecForConfig(
  config: HostConfig,
  command: string,
  cwd: string,
  timeoutMs = 125_000,
  signal?: AbortSignal,
): Promise<unknown> {
  ensureHostEnabled(config);
  const session = getAgentSession(String(config.agentId ?? ""));
  if (!session) throw new Error("agent is not connected");
  const hostId = hostIdForAlias(session.agentId, String(config.agentAlias ?? ""));
  return agentExec(session, hostId, command, cwd, timeoutMs, signal);
}

export async function agentServiceForConfig(
  config: HostConfig,
  spec: unknown,
): Promise<unknown> {
  ensureHostEnabled(config);
  const session = getAgentSession(String(config.agentId ?? ""));
  if (!session) throw new Error("agent is not connected");
  const hostId = hostIdForAlias(session.agentId, String(config.agentAlias ?? ""));
  return agentService(session, hostId, spec);
}

/** Push one duplex service-socket frame to the agent that owns the host. */
export function agentServiceSocketForHost(
  agentId: string,
  hostId: string,
  frame: Record<string, unknown>,
): boolean {
  const session = getAgentSession(agentId);
  if (!session || session.quarantined) return false;
  sendAgentFrame(session, { ...frame, hostId });
  return true;
}

/** Queue a follow-up on the machine that owns the thread, not on the hub. */
export async function agentQueueForConfig(
  config: HostConfig,
  threadId: string,
  text: string,
  timeoutMs = 120_000,
): Promise<{ ok?: boolean; stdout?: string; stderr?: string }> {
  ensureHostEnabled(config);
  const session = getAgentSession(String(config.agentId ?? ""));
  if (!session) throw new Error("agent is not connected");
  assertSessionUsable(session);
  const hostId = hostIdForAlias(session.agentId, String(config.agentAlias ?? ""));
  const id = allocateAgentRequestId();
  assertPendingCapacity(session.queuePending, "queue");
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (session.queuePending.delete(id)) reject(new Error("agent queue timed out"));
    }, timeoutMs);
    session.queuePending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value as { ok?: boolean; stdout?: string; stderr?: string });
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    sendAgentFrame(session, { t: "queue", hostId, id, threadId, text });
  });
}

import type { HostConfig } from "../db.js";
import { ensureHostEnabled } from "../hostDisabled.js";
import {
  agentHasRecentHeartbeat,
  allocateAgentRequestId,
  assertPendingCapacity,
  getAgentSession,
  hostIdForAlias,
  sendAgentFrame,
} from "./registry.js";
import type { AgentSession } from "./types.js";

export function agentRespond(
  session: AgentSession,
  hostId: string,
  requestId: number | string,
  result: unknown,
): void {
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
): Promise<unknown> {
  if (signal?.aborted) {
    const error = new Error("agent exec cancelled");
    error.name = "AbortError";
    throw error;
  }
  const id = allocateAgentRequestId();
  assertPendingCapacity(session.execPending, "exec");
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelling: "abort" | "timeout" | null = null;
    const cancellationError = () => {
      const error = new Error(
        cancelling === "timeout" ? "agent exec timed out" : "agent exec cancelled",
      );
      if (cancelling === "abort") error.name = "AbortError";
      return error;
    };
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
      signal?.removeEventListener("abort", onAbort);
    };
    const requestCancel = (reason: "abort" | "timeout") => {
      if (cancelling || !session.execPending.has(id)) return;
      cancelling = reason;
      cleanup();
      try {
        sendAgentFrame(session, { t: "execCancel", hostId, id });
      } catch (error) {
        session.execPending.delete(id);
        reject(error);
      }
    };
    const onAbort = () => requestCancel("abort");
    timer = setTimeout(() => {
      requestCancel("timeout");
    }, timeoutMs);
    session.execPending.set(id, {
      resolve: (value) => {
        cleanup();
        if (cancelling) reject(cancellationError());
        else resolve(value);
      },
      reject: (error) => {
        cleanup();
        if (cancelling) reject(cancellationError());
        else reject(error);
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
  if (!session) return false;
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

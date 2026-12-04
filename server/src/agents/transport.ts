import type { HostEvent } from "../rpc/host-connection.js";
import type { Transport } from "../rpc/transport.js";
import { agentRespond } from "./operations.js";
import {
  agentHasRecentHeartbeat,
  agentSessionFor,
  allocateAgentRequestId,
  pendingTotal,
  sendAgentFrame,
  subscribeAgentHost,
} from "./registry.js";
import {
  AGENT_PENDING_PER_HOST_LIMIT,
  AGENT_PENDING_TOTAL_LIMIT,
  type AgentSession,
} from "./types.js";

/** Transport backed by one agent host, so the rest of the hub is unchanged. */
export class AgentTransport implements Transport {
  closed = false;
  private readonly session: AgentSession;
  private readonly hostId: string;
  private handlers: {
    onNotification?: (event: HostEvent) => void;
    onServerRequest?: (event: HostEvent) => void;
    onClose?: (error?: Error) => void;
  } = {};
  private unsubscribe: (() => void) | null = null;
  private readonly onSessionClose = () => this.close();

  constructor(session: AgentSession, hostId: string) {
    this.session = session;
    this.hostId = hostId;
    session.closeListeners.add(this.onSessionClose);
  }

  setHandlers(handlers: {
    onNotification?: (event: HostEvent) => void;
    onServerRequest?: (event: HostEvent) => void;
    onClose?: (error?: Error) => void;
  }): void {
    this.handlers = handlers;
    this.unsubscribe?.();
    this.unsubscribe = subscribeAgentHost(this.session, this.hostId, (event) => {
      if ("id" in event) this.handlers.onServerRequest?.(event);
      else this.handlers.onNotification?.(event);
    });
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 60_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error("agent transport closed"));
    if (!agentHasRecentHeartbeat(this.session)) {
      return Promise.reject(new Error("agent link is stale (no heartbeat)"));
    }
    const startedAt = Date.now();
    const id = allocateAgentRequestId();
    const hostPending =
      this.session.pending.get(this.hostId) ??
      new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
    if (hostPending.size >= AGENT_PENDING_PER_HOST_LIMIT) {
      return Promise.reject(new Error("too many pending agent rpc requests"));
    }
    if (pendingTotal(this.session) >= AGENT_PENDING_TOTAL_LIMIT) {
      return Promise.reject(new Error("agent rpc request budget exhausted"));
    }
    this.session.pending.set(this.hostId, hostPending);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!hostPending.delete(id)) return;
        reject(new Error(`${method} timed out on agent host`));
      }, timeoutMs);
      // The app-server protocol has no idempotency key. An automatic replay
      // could execute the same method twice, so a timed-out request settles
      // here instead of being re-sent on the same id.
      const cleanup = (): void => {
        clearTimeout(timer);
      };
      hostPending.set(id, {
        resolve: (value: unknown) => {
          cleanup();
          const ms = Date.now() - startedAt;
          process.stdout.write(`[agent] rpc ${method} ${ms}ms\n`);
          resolve(value as T);
        },
        reject: (error: Error) => {
          cleanup();
          const ms = Date.now() - startedAt;
          if (ms > 2000) process.stdout.write(`[agent] failed rpc ${method} ${ms}ms: ${error.message}\n`);
          reject(error);
        },
      });
      sendAgentFrame(this.session, {
        t: "rpc",
        hostId: this.hostId,
        id,
        method,
        params: params ?? {},
      });
    });
  }

  notify(): void {
    /* the hub never sends notifications to a host */
  }

  respond(id: number | string, result: unknown): void {
    agentRespond(this.session, this.hostId, id, result);
  }

  respondError(id: number | string, code: number, message: string): void {
    agentRespond(this.session, this.hostId, id, { error: { code, message } });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe?.();
    this.session.closeListeners.delete(this.onSessionClose);
    this.handlers.onClose?.();
  }
}

export function agentTransportFor(userId: string, hostId: string): AgentTransport | null {
  const session = agentSessionFor(userId, hostId);
  if (!session || !agentHasRecentHeartbeat(session)) return null;
  return new AgentTransport(session, hostId);
}

import type { HostEvent } from "../rpc/host-connection.js";
import {
  acceptAgentInstance,
  dropAgentSocket,
  getServiceSocketHandler,
  hostIdForAlias,
  isAgentSessionBound,
  isAgentTransportCurrent,
  sendAgentFrame,
  syncAgentHosts,
  trackRequestHistory,
} from "./registry.js";
import type { AgentHostInfo, AgentSession } from "./types.js";

export function handleAgentFrame(session: AgentSession, frame: Record<string, unknown>): void {
  if (!isAgentTransportCurrent(session)) return;
  if (frame.t !== "hello" && !isAgentSessionBound(session)) return;
  session.lastFrameAt = Date.now();
  const type = String(frame.t ?? "");
  if (type === "bye") {
    dropAgentSocket(session.agentId, session);
    try {
      session.socket?.close();
    } catch {
      /* already closed */
    }
    return;
  }
  if (type === "svcws") {
    getServiceSocketHandler()?.(frame);
    return;
  }
  if (type === "hello") {
    const instanceId =
      typeof frame.instanceId === "string" && frame.instanceId.trim()
        ? frame.instanceId.trim().slice(0, 200)
        : null;
    if (!acceptAgentInstance(session, instanceId)) {
      const socket = session.socket;
      dropAgentSocket(session.agentId, session);
      try {
        if (socket && "terminate" in socket && typeof socket.terminate === "function") {
          socket.terminate();
        } else {
          socket?.close(1012, "agent session quarantined");
        }
      } catch {
        /* transport already closed */
      }
      return;
    }
    const hosts = Array.isArray(frame.hosts) ? (frame.hosts as AgentHostInfo[]) : [];
    syncAgentHosts(session, hosts);
    sendAgentFrame(session, {
      t: "ready",
      hosts: hosts.map((info) => hostIdForAlias(session.agentId, String(info.alias))),
    });
    return;
  }
  if (type === "host") {
    const alias = String(frame.alias ?? "");
    const info = session.hosts.get(alias);
    if (info) {
      info.state = String(frame.state ?? "offline") as AgentHostInfo["state"];
      info.error = frame.error ? String(frame.error) : undefined;
    }
    return;
  }
  if (type === "rpcResult") {
    const hostId = String(frame.hostId ?? "");
    const id = Number(frame.id ?? 0);
    const entry = session.pending.get(hostId)?.get(id);
    if (!entry) {
      process.stdout.write(`[agent] dropped rpcResult host=${hostId} id=${id}\n`);
      return;
    }
    session.pending.get(hostId)!.delete(id);
    const error = frame.error as { message?: string } | undefined;
    if (error) entry.reject(new Error(error.message || "agent rpc error"));
    else entry.resolve(frame.result);
    return;
  }
  if (type === "tailResult" || type === "windowResult") {
    const id = Number(frame.id ?? 0);
    const entry = session.tailPending.get(id);
    if (!entry) return;
    session.tailPending.delete(id);
    entry.resolve(String(frame.text ?? ""));
    return;
  }
  if (type === "execCancelAck") {
    const id = Number(frame.id ?? 0);
    const entry = session.execPending.get(id);
    if (!entry) return;
    session.execPending.delete(id);
    const reason =
      typeof frame.reason === "string" && frame.reason.trim()
        ? frame.reason.trim().slice(0, 200)
        : null;
    const processHandle =
      typeof frame.processHandle === "string" || typeof frame.processHandle === "number"
        ? String(frame.processHandle).slice(0, 100)
        : null;
    if (entry.cancelAck) {
      entry.cancelAck(frame.terminated === true, reason, processHandle);
    }
    else {
      entry.reject(
        new Error(
          frame.terminated === true
            ? "agent exec cancelled"
            : `agent exec termination unconfirmed${reason ? `: ${reason}` : ""}`,
        ),
      );
    }
    return;
  }
  if (type === "execResult") {
    const id = Number(frame.id ?? 0);
    const entry = session.execPending.get(id);
    if (!entry) return;
    session.execPending.delete(id);
    const error = frame.error as { message?: string } | string | undefined;
    if (error) {
      entry.reject(
        new Error(typeof error === "string" ? error : error.message || "agent exec failed"),
      );
    } else {
      entry.resolve(frame.result);
    }
    return;
  }
  if (type === "serviceResult") {
    const id = Number(frame.id ?? 0);
    const entry = session.servicePending.get(id);
    if (!entry) return;
    session.servicePending.delete(id);
    const error = frame.error as { message?: string } | string | undefined;
    if (error) {
      entry.reject(
        new Error(typeof error === "string" ? error : error.message || "agent service failed"),
      );
    } else {
      entry.resolve(frame.result);
    }
    return;
  }
  if (type === "queueResult") {
    const id = Number(frame.id ?? 0);
    const entry = session.queuePending.get(id);
    if (!entry) return;
    session.queuePending.delete(id);
    const error = frame.error as { message?: string } | string | undefined;
    if (error) {
      entry.reject(
        new Error(typeof error === "string" ? error : error.message || "agent queue failed"),
      );
    } else {
      entry.resolve(frame.result);
    }
    return;
  }
  if (type === "agyResult") {
    const id = Number(frame.id ?? 0);
    const entry = session.agyPending.get(id);
    if (!entry) return;
    session.agyPending.delete(id);
    const error = frame.error as { message?: string } | undefined;
    if (error) entry.reject(new Error(error.message || "agent agy error"));
    else entry.resolve(frame.result);
    return;
  }
  if (type === "agyEvent") {
    const hostId = String(frame.hostId ?? "");
    const conversationId = String(frame.conversationId ?? "");
    const event = frame.event as Record<string, unknown> | undefined;
    if (!event) return;
    const listeners = session.agyListeners.get(`${hostId}:${conversationId}`);
    if (!listeners) return;
    for (const listener of listeners) listener(conversationId, event);
    return;
  }
  if (type === "notify" || type === "srvReq") {
    if (type === "srvReq" && (frame.requestScope !== "connection" || typeof frame.id !== "string")) return;
    const hostId = String(frame.hostId ?? "");
    const params = (frame.params as Record<string, unknown>) ?? {};
    const requestId = type === "srvReq" ? frame.id
      : frame.method === "serverRequest/resolved" ? params.requestId : undefined;
    if (typeof requestId === "string") {
      const key = `${hostId}:${requestId}`;
      // Poll batches can retry or arrive out of order. An invalidation also
      // reserves the ID, so a delayed request cannot revive an old approval.
      if (type === "srvReq" && session.seenServerRequests.has(key)) return;
      trackRequestHistory(session, key);
    }
    const listeners = session.listeners.get(hostId);
    if (!listeners) return;
    const event =
      type === "notify"
        ? { method: String(frame.method ?? ""), params }
        : {
            id: (frame.id as number | string) ?? 0,
            method: String(frame.method ?? ""),
            params,
          };
    for (const listener of listeners) listener(event as HostEvent);
    return;
  }
  if (type === "helloResult" || type === "ready") return;
}

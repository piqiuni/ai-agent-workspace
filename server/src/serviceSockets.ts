import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import {
  buildBoundedWsServerOptions,
  DEFAULT_WS_SERVICE_MAX_PAYLOAD_BYTES,
} from "./wsCompression.js";
import { readSessionToken } from "./auth.js";
import { findUserById, getHost, touchServiceRow, type HostRow } from "./db.js";
import { connectionFor } from "./hub.js";
import type { HostConnection } from "./rpc/host-connection.js";
import {
  agentServiceSocketForHost,
  onAgentServiceSocket,
  onAgentSocketClosed,
} from "./agents.js";
import { isHostDisabled } from "./hostDisabled.js";
import { getService, serviceByHostLabel, type ServiceRecord } from "./services.js";
import type { SshForwardLease } from "./rpc/sshForwardManager.js";

interface Tunnel {
  id: number;
  agentId: string;
  hostId: string;
  browser: WebSocket;
  mode: "agent" | "local" | "ssh";
  opened: boolean;
  closed: boolean;
  pending: Array<{ data: Buffer; binary: boolean }>;
  pendingBytes: number;
  direct: WebSocket | null;
  lease: SshForwardLease | null;
  unsubscribeForward: (() => void) | null;
}

const tunnels = new Map<number, Tunnel>();
const MAX_PENDING = 4 * 1024 * 1024;
let nextTunnelId = 1;

/**
 * A mapped dev service can use WebSockets (Vite HMR, socket.io, ...). The hub
 * authenticates the browser handshake, then mirrors the socket to the agent
 * with small JSON frames. The agent connects to the service locally, or over
 * an SSH -L forward when it is the aggregator for another machine.
 */
export const serviceSocketServer = new WebSocketServer(
  buildBoundedWsServerOptions({
    noServer: true,
    maxPayload: DEFAULT_WS_SERVICE_MAX_PAYLOAD_BYTES,
    handleProtocols: (protocols) => protocols.values().next().value ?? false,
  }),
);

function cookieValue(header: string | undefined, name: string): string {
  for (const part of String(header ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== name) continue;
    return part.slice(index + 1).trim();
  }
  return "";
}

/** Hostname mode strips only the service-auth token; app tokens stay intact. */
function serviceSocketPath(
  pathname: string,
  search: string,
  serviceToken: string | null = null,
): string {
  const params = new URLSearchParams(search);
  if (serviceToken && params.get("token") === serviceToken) params.delete("token");
  const query = params.toString();
  return `${pathname}${query ? `?${query}` : ""}`;
}

/** `ws` only accepts protocol close codes upstream; map abrupt 1006 to 1000. */
function serviceCloseCode(code: number): number {
  if (
    (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) ||
    (code >= 3000 && code <= 4999)
  ) {
    return code;
  }
  return 1000;
}

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  socket.write(
    `HTTP/1.1 ${status} ${message}\r\n` +
      "Connection: close\r\n" +
      "Content-Type: text/plain\r\n" +
      `Content-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`,
  );
  socket.destroy();
}

function sendToAgent(tunnel: Tunnel, frame: Record<string, unknown>): boolean {
  return agentServiceSocketForHost(tunnel.agentId, tunnel.hostId, frame);
}

function closeBrowser(tunnel: Tunnel, code: number, reason: string): void {
  if (tunnel.closed) return;
  tunnel.closed = true;
  if (tunnels.get(tunnel.id) === tunnel) tunnels.delete(tunnel.id);
  releaseTunnelResources(tunnel, code, reason);
  try {
    tunnel.browser.close(serviceCloseCode(code), reason.slice(0, 120));
  } catch {
    /* already gone */
  }
}

/** Every SSH forward lease and manager subscription is released at most once. */
function releaseTunnelResources(tunnel: Tunnel, code: number, reason: string): void {
  const unsubscribe = tunnel.unsubscribeForward;
  tunnel.unsubscribeForward = null;
  if (unsubscribe) unsubscribe();
  const lease = tunnel.lease;
  tunnel.lease = null;
  if (lease) lease.release();
  const direct = tunnel.direct;
  tunnel.direct = null;
  if (direct) {
    try {
      direct.close(serviceCloseCode(code), reason.slice(0, 120));
    } catch {
      /* already gone */
    }
  }
}

function forwardToBrowser(tunnel: Tunnel, data: Buffer, binary: boolean): void {
  if (tunnel.closed) return;
  try {
    if (binary) tunnel.browser.send(data);
    else tunnel.browser.send(data.toString("utf8"));
  } catch {
    closeBrowser(tunnel, 1011, "service socket closed");
  }
}

function forwardToService(tunnel: Tunnel, data: Buffer, binary: boolean): void {
  if (tunnel.direct) {
    try {
      if (binary) tunnel.direct.send(data);
      else tunnel.direct.send(data.toString("utf8"));
    } catch {
      closeBrowser(tunnel, 1011, "service socket closed");
    }
    return;
  }
  sendToAgent(tunnel, {
    t: "svcws",
    id: tunnel.id,
    op: "send",
    data: data.toString("base64"),
    binary,
  });
}

/**
 * A local Host owns its service port on this machine, so the hub can dial
 * loopback directly. No browser headers are copied: the upstream app sees only
 * the negotiated WebSocket handshake.
 */
function openDirectTunnel(
  tunnel: Tunnel,
  localPort: number,
  path: string,
  protocols: string[],
): void {
  const url = `ws://127.0.0.1:${localPort}${path}`;
  let socket: WebSocket;
  try {
    socket = protocols.length ? new WebSocket(url, protocols) : new WebSocket(url);
  } catch {
    closeBrowser(tunnel, 1011, "local service socket failed");
    return;
  }
  tunnel.direct = socket;

  socket.on("open", () => {
    if (tunnel.closed) return;
    tunnel.opened = true;
    for (const entry of tunnel.pending) {
      forwardToService(tunnel, entry.data, entry.binary);
    }
    tunnel.pending = [];
    tunnel.pendingBytes = 0;
  });

  socket.on("message", (data, binary) => {
    if (tunnel.closed) return;
    forwardToBrowser(
      tunnel,
      Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer),
      Boolean(binary),
    );
  });

  socket.on("close", (code, reason) => {
    tunnel.direct = null;
    closeBrowser(tunnel, code || 1000, String(reason || "service closed"));
  });

  socket.on("error", () => {
    closeBrowser(tunnel, 1011, "local service socket failed");
  });
}

function openTunnel(
  browser: WebSocket,
  host: HostRow,
  service: ServiceRecord,
  path: string,
  protocols: string[],
  resolveConnection: (userId: string, host: HostRow) => HostConnection,
): void {
  if (
    host.config.kind !== "agent" &&
    host.config.kind !== "local" &&
    host.config.kind !== "ssh"
  ) {
    browser.close(1011, "websocket mapping requires an agent, local or SSH host");
    return;
  }
  if (isHostDisabled(host.config)) {
    browser.close(1011, "host is disabled");
    return;
  }
  const id = nextTunnelId++;
  const tunnel: Tunnel = {
    id,
    agentId: String(host.config.agentId ?? ""),
    hostId: host.id,
    browser,
    mode: host.config.kind,
    opened: false,
    closed: false,
    pending: [],
    pendingBytes: 0,
    direct: null,
    lease: null,
    unsubscribeForward: null,
  };
  tunnels.set(id, tunnel);
  touchServiceRow(service.id);

  browser.on("message", (raw, isBinary) => {
    if (tunnel.closed) return;
    const data = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), "utf8");
    if (!tunnel.opened) {
      tunnel.pendingBytes += data.byteLength;
      if (tunnel.pendingBytes > MAX_PENDING) {
        closeBrowser(tunnel, 1009, "websocket buffer overflow");
        return;
      }
      tunnel.pending.push({ data, binary: isBinary });
      return;
    }
    forwardToService(tunnel, data, isBinary);
  });

  browser.on("close", (code, reason) => {
    if (tunnel.closed) return;
    tunnel.closed = true;
    if (tunnels.get(id) === tunnel) tunnels.delete(id);
    const hadDirect = tunnel.direct !== null;
    releaseTunnelResources(tunnel, code, String(reason || "browser closed"));
    if (hadDirect || tunnel.mode !== "agent") return;
    sendToAgent(tunnel, {
      t: "svcws",
      id,
      op: "close",
      code,
      reason: String(reason || ""),
    });
  });

  browser.on("error", () => closeBrowser(tunnel, 1011, "browser socket failed"));

  if (host.config.kind === "local") {
    openDirectTunnel(tunnel, service.port, path, protocols);
    return;
  }

  if (host.config.kind === "ssh") {
    void openSshTunnel(tunnel, host, service, path, protocols, resolveConnection);
    return;
  }

  const opened = sendToAgent(tunnel, {
    t: "svcws",
    id,
    op: "open",
    port: service.port,
    path,
    protocols,
    scheme: "http",
  });
  if (!opened) closeBrowser(tunnel, 1011, "agent is not connected");
}

/**
 * SSH service sockets share one Host-owned forward per remote port. The lease
 * belongs to this browser tunnel only; losing the forward closes that tunnel
 * and never touches the Host connection, approvals or app-server transport.
 */
async function openSshTunnel(
  tunnel: Tunnel,
  host: HostRow,
  service: ServiceRecord,
  path: string,
  protocols: string[],
  resolveConnection: (userId: string, host: HostRow) => HostConnection,
): Promise<void> {
  try {
    const connection = resolveConnection(host.userId, host);
    const lease = await connection.forwards.acquire(host.id, host.config, service.port);
    if (tunnel.closed) {
      lease.release();
      return;
    }
    tunnel.lease = lease;
    tunnel.unsubscribeForward = connection.forwards.subscribe((event) => {
      if (tunnel.closed) return;
      if (
        event.hostId !== host.id ||
        event.remotePort !== service.port ||
        event.localPort !== lease.localPort
      ) {
        return;
      }
      closeBrowser(tunnel, 1011, "SSH forward closed");
    });
    if (!lease.alive) {
      closeBrowser(tunnel, 1011, "SSH forward closed");
      return;
    }
    openDirectTunnel(tunnel, lease.localPort, path, protocols);
  } catch {
    closeBrowser(tunnel, 1011, "SSH forward unavailable");
  }
}

function handleAgentServiceSocket(frame: Record<string, unknown>): void {
  const id = Number(frame.id ?? 0);
  const tunnel = tunnels.get(id);
  // SSH and local tunnels are not addressable by agent frames.
  if (!tunnel || tunnel.mode !== "agent") return;
  const op = String(frame.op ?? "");
  if (op === "open") {
    if (frame.error) {
      closeBrowser(tunnel, 1011, String(frame.error));
      return;
    }
    tunnel.opened = true;
    // Messages sent while the agent was still dialing the service belong to
    // the service, not to the browser.
    for (const entry of tunnel.pending) {
      sendToAgent(tunnel, {
        t: "svcws",
        id,
        op: "send",
        data: entry.data.toString("base64"),
        binary: entry.binary,
      });
    }
    tunnel.pending = [];
    tunnel.pendingBytes = 0;
    return;
  }
  if (op === "message") {
    forwardToBrowser(tunnel, Buffer.from(String(frame.data ?? ""), "base64"), Boolean(frame.binary));
    return;
  }
  if (op === "close") {
    closeBrowser(tunnel, 1000, String(frame.reason ?? "service closed"));
    return;
  }
  if (op === "error") {
    closeBrowser(tunnel, 1011, String(frame.message ?? "service socket failed"));
  }
}

onAgentServiceSocket(handleAgentServiceSocket);
onAgentSocketClosed((agentId) => {
  for (const tunnel of [...tunnels.values()]) {
    if (tunnel.mode === "agent" && tunnel.agentId === agentId) {
      closeBrowser(tunnel, 1011, "agent disconnected");
    }
  }
});

/**
 * Routes /svc/:sid/* to its service after session-cookie authentication.
 * A wildcard service subdomain authenticates with its ch_service token instead,
 * which gives each mapped app an independent cookie and origin scope.
 */
export interface ServiceUpgradeOptions {
  /** Test seam and future Gateway replacement hook; defaults to the shared hub. */
  connectionFor?: (userId: string, host: HostRow) => HostConnection;
}

export function handleServiceUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  options: ServiceUpgradeOptions = {},
): void {
  const url = new URL(request.url ?? "/", "http://localhost");
  const segments = url.pathname.split("/");
  let service: ServiceRecord | null = null;
  let host: HostRow | null = null;
  let path = "/";
  const protocols = String(request.headers["sec-websocket-protocol"] ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  if (segments[1] === "svc" && segments[2]) {
    const payload = readSessionToken(cookieValue(request.headers.cookie, "ch_session"));
    const user = payload ? findUserById(payload.uid) : null;
    if (!user) {
      rejectUpgrade(socket, 401, "unauthenticated");
      return;
    }
    const seg = decodeURIComponent(segments[2]);
    const direct = getService(user.id, seg);
    const byLabel = direct ? null : serviceByHostLabel(seg.trim().toLowerCase());
    service = direct ?? (byLabel && byLabel.userId === user.id ? byLabel : null);
    host = service ? getHost(user.id, service.hostId) : null;
    path = serviceSocketPath(url.pathname, url.search);
  } else {
    const hostname = (String(request.headers.host ?? "").split(":")[0] ?? "").toLowerCase();
    const label = hostname.split(".")[0] ?? "";
    service = label ? serviceByHostLabel(label) : null;
    if (service) {
      const queryToken = String(url.searchParams.get("token") ?? "");
      const cookieToken = cookieValue(request.headers.cookie, "ch_service");
      if (queryToken !== service.token && cookieToken !== service.token) {
        rejectUpgrade(socket, 401, "service token is required");
        return;
      }
      host = getHost(service.userId, service.hostId);
      path = serviceSocketPath(url.pathname, url.search, service.token);
    }
  }

  if (!service || !host) {
    rejectUpgrade(socket, 404, "service not found");
    return;
  }

  serviceSocketServer.handleUpgrade(request, socket, head, (browser) => {
    openTunnel(browser, host, service, path, protocols, options.connectionFor ?? connectionFor);
  });
}

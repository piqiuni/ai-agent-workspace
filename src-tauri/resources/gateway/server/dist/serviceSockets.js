import { WebSocketServer } from "ws";
import { readSessionToken } from "./auth.js";
import { findUserById, getHost, touchServiceRow } from "./db.js";
import { agentServiceSocketForHost, onAgentServiceSocket, onAgentSocketClosed, } from "./agents.js";
import { getService, serviceByHostLabel } from "./services.js";
const tunnels = new Map();
const MAX_PENDING = 4 * 1024 * 1024;
let nextTunnelId = 1;
/**
 * A mapped dev service can use WebSockets (Vite HMR, socket.io, ...). The hub
 * authenticates the browser handshake, then mirrors the socket to the agent
 * with small JSON frames. The agent connects to the service locally, or over
 * an SSH -L forward when it is the aggregator for another machine.
 */
export const serviceSocketServer = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => protocols.values().next().value ?? false,
});
function cookieValue(header, name) {
    for (const part of String(header ?? "").split(";")) {
        const index = part.indexOf("=");
        if (index < 0)
            continue;
        if (part.slice(0, index).trim() !== name)
            continue;
        return part.slice(index + 1).trim();
    }
    return "";
}
function rejectUpgrade(socket, status, message) {
    socket.write(`HTTP/1.1 ${status} ${message}\r\n` +
        "Connection: close\r\n" +
        "Content-Type: text/plain\r\n" +
        `Content-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`);
    socket.destroy();
}
function sendToAgent(tunnel, frame) {
    return agentServiceSocketForHost(tunnel.agentId, tunnel.hostId, frame);
}
function closeBrowser(tunnel, code, reason) {
    if (tunnel.closed)
        return;
    tunnel.closed = true;
    tunnels.delete(tunnel.id);
    try {
        tunnel.browser.close(code, reason.slice(0, 120));
    }
    catch {
        /* already gone */
    }
}
function forwardToBrowser(tunnel, data, binary) {
    if (tunnel.closed)
        return;
    try {
        if (binary)
            tunnel.browser.send(data);
        else
            tunnel.browser.send(data.toString("utf8"));
    }
    catch {
        closeBrowser(tunnel, 1011, "service socket closed");
    }
}
function openTunnel(browser, host, service, path, protocols) {
    if (host.config.kind !== "agent") {
        browser.close(1011, "websocket mapping requires an agent host");
        return;
    }
    const id = nextTunnelId++;
    const tunnel = {
        id,
        agentId: String(host.config.agentId ?? ""),
        hostId: host.id,
        browser,
        opened: false,
        closed: false,
        pending: [],
        pendingBytes: 0,
    };
    tunnels.set(id, tunnel);
    touchServiceRow(service.id);
    browser.on("message", (raw, isBinary) => {
        if (tunnel.closed)
            return;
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
        sendToAgent(tunnel, {
            t: "svcws",
            id,
            op: "send",
            data: data.toString("base64"),
            binary: isBinary,
        });
    });
    browser.on("close", (code, reason) => {
        if (tunnel.closed)
            return;
        tunnel.closed = true;
        tunnels.delete(id);
        sendToAgent(tunnel, {
            t: "svcws",
            id,
            op: "close",
            code,
            reason: String(reason || ""),
        });
    });
    browser.on("error", () => closeBrowser(tunnel, 1011, "browser socket failed"));
    const opened = sendToAgent(tunnel, {
        t: "svcws",
        id,
        op: "open",
        port: service.port,
        path,
        protocols,
        scheme: "http",
    });
    if (!opened)
        closeBrowser(tunnel, 1011, "agent is not connected");
}
function handleAgentServiceSocket(frame) {
    const id = Number(frame.id ?? 0);
    const tunnel = tunnels.get(id);
    if (!tunnel)
        return;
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
        if (tunnel.agentId === agentId)
            closeBrowser(tunnel, 1011, "agent disconnected");
    }
});
/**
 * Routes /svc/:sid/* to its service after session-cookie authentication.
 * A wildcard service subdomain authenticates with its ch_service token instead,
 * which gives each mapped app an independent cookie and origin scope.
 */
export function handleServiceUpgrade(request, socket, head) {
    const url = new URL(request.url ?? "/", "http://localhost");
    const segments = url.pathname.split("/");
    let service = null;
    let host = null;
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
        service = getService(user.id, decodeURIComponent(segments[2]));
        host = service ? getHost(user.id, service.hostId) : null;
        path = `/${segments.slice(3).join("/")}${url.search}`;
    }
    else {
        const hostname = (String(request.headers.host ?? "").split(":")[0] ?? "").toLowerCase();
        const label = hostname.split(".")[0] ?? "";
        service = label ? serviceByHostLabel(label) : null;
        if (service) {
            const token = String(url.searchParams.get("token") ?? "") ||
                cookieValue(request.headers.cookie, "ch_service");
            if (!token || token !== service.token) {
                rejectUpgrade(socket, 401, "service token is required");
                return;
            }
            host = getHost(service.userId, service.hostId);
            path = `${url.pathname}${url.search}`;
        }
    }
    if (!service || !host) {
        rejectUpgrade(socket, 404, "service not found");
        return;
    }
    serviceSocketServer.handleUpgrade(request, socket, head, (browser) => {
        openTunnel(browser, host, service, path, protocols);
    });
}
//# sourceMappingURL=serviceSockets.js.map
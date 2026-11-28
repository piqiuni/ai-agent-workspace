import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { StdioTransport, WebSocketTransport } from "./transport.js";
import { env } from "../env.js";
import { agentHostState, agentTransportFor, agentVersionFor } from "../agents.js";
const INIT_TIMEOUT_MS = Number(process.env.CODEX_HUB_INIT_TIMEOUT_MS || 25_000);
function quote(value) {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}
export function sshArgs(config) {
    const args = ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15"];
    if (config.sshKeyPath)
        args.push("-i", config.sshKeyPath, "-o", "IdentitiesOnly=yes");
    if (config.sshPort)
        args.push("-p", String(config.sshPort));
    const target = String(config.sshTarget || "").trim();
    if (!target)
        throw new Error("sshTarget is required for an ssh host");
    args.push("--", target);
    return args;
}
function remoteCommand(config, command) {
    const parts = command.map(quote);
    if (config.codexHome)
        parts.unshift(`CODEX_HOME=${quote(config.codexHome)}`);
    return parts.join(" ");
}
export function runRemote(config, command, timeoutMs = 30_000) {
    if (config.kind !== "ssh") {
        const result = spawnSync(command[0], command.slice(1), {
            timeout: timeoutMs,
            encoding: "utf8",
            windowsHide: true,
            env: { ...process.env, ...(config.codexHome ? { CODEX_HOME: config.codexHome } : {}) },
        });
        return {
            ok: result.status === 0,
            stdout: result.stdout || "",
            stderr: result.stderr || "",
            code: result.status,
        };
    }
    const result = spawnSync("ssh", [...sshArgs(config), remoteCommand(config, command)], { timeout: timeoutMs, encoding: "utf8", windowsHide: true });
    return {
        ok: result.status === 0,
        stdout: result.stdout || "",
        stderr: result.stderr || "",
        code: result.status,
    };
}
/** Same as runRemote, but forwards a buffer to the remote stdin. */
export function runRemoteInput(config, command, input, timeoutMs = 60_000) {
    if (config.kind !== "ssh") {
        return { ok: false, stdout: "", stderr: "not an ssh host" };
    }
    const result = spawnSync("ssh", [...sshArgs(config), remoteCommand(config, command)], { timeout: timeoutMs, input, encoding: "utf8", windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    return { ok: result.status === 0, stdout: result.stdout || "", stderr: result.stderr || "" };
}
export class HostConnection {
    host;
    state = {
        status: "unknown",
        lastSeenAt: null,
        error: null,
        serverVersion: null,
        codexHome: null,
    };
    transport = null;
    managedChild = null;
    listeners = new Set();
    connecting = null;
    lastUsedAt = Date.now();
    constructor(host) {
        this.host = host;
    }
    get connected() {
        return Boolean(this.transport && !this.transport.closed);
    }
    get idleForMs() {
        return Date.now() - this.lastUsedAt;
    }
    subscribe(listener) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }
    emit(event) {
        for (const listener of this.listeners)
            listener(event);
    }
    async ensureConnected() {
        if (this.transport && !this.transport.closed) {
            this.lastUsedAt = Date.now();
            return this.transport;
        }
        this.connecting ??= this.open();
        try {
            await this.connecting;
        }
        finally {
            this.connecting = null;
        }
        if (!this.transport)
            throw new Error(this.state.error || "host is not connected");
        this.lastUsedAt = Date.now();
        return this.transport;
    }
    async open() {
        const config = this.host.config;
        this.state.status = "unknown";
        this.state.error = null;
        let transport;
        try {
            if (config.kind === "agent") {
                const agentTransport = agentTransportFor(this.host.userId, this.host.id);
                if (!agentTransport)
                    throw new Error("agent is not connected");
                transport = agentTransport;
            }
            else if (config.kind === "ws") {
                if (!config.wsUrl)
                    throw new Error("wsUrl is required for a ws host");
                const wsTransport = new WebSocketTransport(config.wsUrl);
                await wsTransport.ready();
                transport = wsTransport;
            }
            else if (config.kind === "ssh") {
                transport = new StdioTransport({
                    command: "ssh",
                    args: [...sshArgs(config), remoteCommand(config, [config.codexBin || env.codexBin, "app-server", "proxy"])],
                });
            }
            else {
                transport = await this.openLocalManaged(config);
            }
        }
        catch (error) {
            this.state.status = "offline";
            this.state.error = error.message;
            throw error;
        }
        transport.setHandlers({
            onNotification: (notification) => this.emit(notification),
            onServerRequest: (request) => this.emit(request),
            onClose: (error) => {
                if (this.transport === transport) {
                    this.state.status = "offline";
                    this.state.error = error?.message ?? "connection closed";
                    this.transport = null;
                }
            },
        });
        this.transport = transport;
        if (config.kind === "agent") {
            const state = agentHostState(this.host.userId, this.host.id);
            this.state.serverVersion = agentVersionFor(this.host.userId, this.host.id) ?? "agent";
            this.state.status = state.state === "offline" ? "offline" : "online";
            this.state.error = state.error;
            this.state.lastSeenAt = Date.now();
            if (state.state === "offline") {
                transport.close();
                this.transport = null;
                throw new Error(state.error || "agent host is offline");
            }
            return;
        }
        try {
            const init = await transport.request("initialize", {
                clientInfo: { name: "codex_hub", title: "codex-hub", version: "0.1.0" },
                capabilities: { experimentalApi: true },
            }, INIT_TIMEOUT_MS);
            transport.notify("initialized", {});
            this.state.serverVersion = init?.userAgent ?? null;
            this.state.codexHome = init?.codexHome ?? null;
            this.state.status = "online";
            this.state.lastSeenAt = Date.now();
            this.state.error = null;
        }
        catch (error) {
            const message = error.message || "initialize failed";
            this.state.status = /auth|login/i.test(message) ? "auth-required" : "offline";
            this.state.error = message;
            transport.close();
            this.transport = null;
            throw error;
        }
    }
    /**
     * The hub can own a local app-server. It shares `~/.codex` with the desktop
     * app (same threads, same history) but keeps its own writer lock namespace,
     * so read-only browsing never disturbs an open desktop conversation.
     */
    async openLocalManaged(config) {
        const port = 20_000 + (parseInt(crypto.createHash("sha1").update(this.host.id).digest("hex").slice(0, 6), 16) % 20_000);
        const bin = config.codexBin || env.codexBin;
        const child = spawn(bin, ["app-server", "--listen", `ws://127.0.0.1:${port}`], {
            stdio: ["ignore", "ignore", "pipe"],
            windowsHide: true,
            env: { ...process.env, ...(config.codexHome ? { CODEX_HOME: config.codexHome } : {}) },
        });
        this.managedChild = child;
        const started = Date.now();
        while (Date.now() - started < 15_000) {
            await new Promise((resolve) => setTimeout(resolve, 250));
            if (child.exitCode !== null) {
                throw new Error(`codex app-server exited with code ${child.exitCode}`);
            }
            try {
                const response = await fetch(`http://127.0.0.1:${port}/readyz`);
                if (response.ok)
                    break;
            }
            catch {
                /* not ready yet */
            }
        }
        const transport = new WebSocketTransport(`ws://127.0.0.1:${port}`);
        await transport.ready();
        return transport;
    }
    async request(method, params, timeoutMs) {
        const transport = await this.ensureConnected();
        return transport.request(method, params, timeoutMs);
    }
    respond(id, result) {
        this.transport?.respond(id, result);
    }
    respondError(id, code, message) {
        this.transport?.respondError(id, code, message);
    }
    close() {
        this.transport?.close();
        this.transport = null;
        try {
            this.managedChild?.kill();
        }
        catch {
            /* ignore */
        }
        this.managedChild = null;
    }
}
//# sourceMappingURL=host-connection.js.map
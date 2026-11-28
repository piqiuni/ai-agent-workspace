import { spawn } from "node:child_process";
import readline from "node:readline";
export class RpcError extends Error {
    method;
    code;
    data;
    constructor(method, message, code = null, data = null) {
        super(message);
        this.name = "RpcError";
        this.method = method;
        this.code = code;
        this.data = data;
    }
}
const DEFAULT_TIMEOUT_MS = 60_000;
class BaseTransport {
    handlers = {};
    nextId = 1;
    pending = new Map();
    closed = false;
    setHandlers(handlers) {
        this.handlers = handlers;
    }
    request(method, params, timeoutMs = DEFAULT_TIMEOUT_MS) {
        if (this.closed)
            return Promise.reject(new RpcError(method, "transport closed"));
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                if (!this.pending.delete(id))
                    return;
                reject(new RpcError(method, `${method} timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            this.pending.set(id, {
                method,
                resolve: (value) => {
                    clearTimeout(timer);
                    resolve(value);
                },
                reject: (error) => {
                    clearTimeout(timer);
                    reject(error);
                },
            });
            this.send({ id, method, params: params ?? {} });
        });
    }
    respond(id, result) {
        this.send({ id, result: result ?? null });
    }
    notify(method, params = {}) {
        this.send({ method, params });
    }
    respondError(id, code, message) {
        this.send({ id, error: { code, message } });
    }
    handleMessage(raw) {
        let message;
        try {
            message = JSON.parse(raw);
        }
        catch {
            return;
        }
        if (typeof message.method === "string") {
            if (message.id !== undefined) {
                this.handlers.onServerRequest?.({
                    id: message.id,
                    method: message.method,
                    params: message.params ?? {},
                });
            }
            else {
                this.handlers.onNotification?.({
                    method: message.method,
                    params: message.params ?? {},
                });
            }
            return;
        }
        const id = Number(message.id);
        const entry = this.pending.get(id);
        if (!entry)
            return;
        this.pending.delete(id);
        const error = message.error;
        if (error) {
            entry.reject(new RpcError(entry.method, error.message || "rpc error", error.code ?? null, error.data));
        }
        else {
            entry.resolve(message.result);
        }
    }
    markClosed(error) {
        if (this.closed)
            return;
        this.closed = true;
        for (const entry of this.pending.values()) {
            entry.reject(new RpcError(entry.method, "connection closed before the request completed"));
        }
        this.pending.clear();
        this.handlers.onClose?.(error);
    }
    close() {
        this.markClosed();
    }
}
export class StdioTransport extends BaseTransport {
    child;
    decoder;
    constructor(spec) {
        super();
        this.child = spawn(spec.command, spec.args, {
            stdio: ["pipe", "pipe", "pipe"],
            env: { ...process.env, ...(spec.env ?? {}) },
            cwd: spec.cwd,
            windowsHide: true,
        });
        this.decoder = readline.createInterface({ input: this.child.stdout });
        this.decoder.on("line", (line) => this.handleMessage(line));
        this.child.stderr.setEncoding("utf8");
        this.child.stderr.on("data", () => {
            /* Codex logs to stderr; protocol data never goes there. */
        });
        this.child.on("error", (error) => this.markClosed(error));
        this.child.on("exit", (code, signal) => {
            if (!this.closed) {
                this.markClosed(new Error(`app-server exited (code=${code}, signal=${signal ?? "none"})`));
            }
        });
    }
    send(message) {
        if (this.closed)
            return;
        try {
            this.child.stdin.write(`${JSON.stringify(message)}\n`);
        }
        catch (error) {
            this.markClosed(error);
        }
    }
    close() {
        super.close();
        try {
            this.decoder.close();
        }
        catch {
            /* ignore */
        }
        try {
            this.child.kill();
        }
        catch {
            /* ignore */
        }
    }
}
export class WebSocketTransport extends BaseTransport {
    socket;
    constructor(url) {
        super();
        this.socket = new WebSocket(url);
        this.socket.addEventListener("message", (event) => this.handleMessage(String(event.data)));
        this.socket.addEventListener("close", () => this.markClosed());
        this.socket.addEventListener("error", () => this.markClosed(new Error(`websocket error at ${url}`)));
        this.open = new Promise((resolve, reject) => {
            this.socket.addEventListener("open", () => resolve());
            this.socket.addEventListener("error", () => reject(new Error(`cannot open ${url}`)));
            this.socket.addEventListener("close", () => reject(new Error(`closed before open: ${url}`)));
        });
    }
    open;
    async ready() {
        await this.open;
    }
    send(message) {
        if (this.closed)
            return;
        this.socket.send(JSON.stringify(message));
    }
    close() {
        super.close();
        try {
            this.socket.close();
        }
        catch {
            /* ignore */
        }
    }
}
//# sourceMappingURL=transport.js.map
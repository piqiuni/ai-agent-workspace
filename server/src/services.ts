import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import type { HostRow } from "./db.js";
import {
  deleteServiceRow,
  findServiceByHostLabel,
  findServiceByHostPort,
  findServiceRow,
  insertServiceRow,
  listServiceRows,
  touchServiceRow,
} from "./db.js";
import { connectionFor } from "./hub.js";
import { agentServiceForConfig } from "./agents.js";
import { runRemoteAsync } from "./rpc/host-remote-exec.js";
import {
  hostPrefersDirectSshExec,
  isCommandExecSandboxError,
  markHostDirectSshExec,
} from "./rpc/sshExecFallback.js";
import { runRemotePython } from "./rpc/windowsSsh.js";
import {
  serviceLoopbackScheme,
  stripHubAuthCookies,
} from "./serviceProxyPolicy.js";

export interface ServiceRecord {
  id: string;
  hostLabel: string;
  token: string;
  userId: string;
  hostId: string;
  port: number;
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface ServiceRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Buffer | null;
}

export interface ServiceResponse {
  status: number;
  headers: Array<[string, string]>;
  body: Buffer;
}

export type ServicePortState =
  | "listening"
  | "unreachable"
  | "host-offline"
  | "unsupported";

export interface ServiceStatusProbe {
  serviceId: string;
  hostId: string;
  port: number;
  reachable: boolean;
  state: ServicePortState;
  latencyMs: number | null;
  checkedAt: number;
  detail: string;
}

const MAX_SERVICES_PER_USER = 24;
const MAX_BODY = 32 * 1024 * 1024;
const MAX_RESPONSE = 32 * 1024 * 1024;

const PROXY_SCRIPT = `
import sys, json, base64, http.client, ssl
spec = json.loads(base64.b64decode(sys.argv[1]).decode("utf-8"))
port = int(spec["port"])
path = spec.get("path") or "/"
body = base64.b64decode(spec["body"]) if spec.get("body") else None
headers = {str(k): str(v) for k, v in (spec.get("headers") or {}).items()}
headers["Host"] = "localhost:%d" % port
headers["Accept-Encoding"] = "identity"
headers["Connection"] = "close"
if spec.get("scheme") == "https":
    conn = http.client.HTTPSConnection(
        "127.0.0.1", port, timeout=25, context=ssl._create_unverified_context()
    )
else:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=25)
conn.request(spec.get("method") or "GET", path, body=body, headers=headers)
response = conn.getresponse()
data = response.read()
out = {
    "status": response.status,
    "headers": [[str(k), str(v)] for k, v in response.getheaders()],
    "body": base64.b64encode(data).decode("ascii"),
}
print(json.dumps(out))
`;

function portOf(value: unknown): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("port must be an integer between 1 and 65535");
  }
  return port;
}

export function createService(
  userId: string,
  hostId: string,
  portInput: unknown,
  labelInput?: unknown,
): ServiceRecord {
  const port = portOf(portInput);
  const existing = findServiceByHostPort(userId, hostId, port);
  if (existing) {
    touchServiceRow(existing.id);
    return existing;
  }
  const owned = listServiceRows(userId);
  if (owned.length >= MAX_SERVICES_PER_USER) {
    throw new Error("too many open services");
  }
  const record = insertServiceRow({
    id: crypto.randomBytes(12).toString("base64url"),
    hostLabel: crypto.randomBytes(6).toString("hex"),
    token: crypto.randomBytes(24).toString("base64url"),
    userId,
    hostId,
    port,
    label: String(labelInput ?? "").trim().slice(0, 80) || "Web app",
  });
  return record;
}

export function publicServiceUrl(record: ServiceRecord): string | null {
  const domain = String(process.env.CODEX_HUB_SERVICE_DOMAIN ?? "").trim();
  if (!domain) return null;
  const scheme = String(process.env.CODEX_HUB_SERVICE_SCHEME ?? "https")
    .trim()
    .toLowerCase();
  return `${scheme === "http" ? "http" : "https"}://${record.hostLabel}.${domain}/?token=${record.token}`;
}

export function serviceByHostLabel(label: string): ServiceRecord | null {
  return findServiceByHostLabel(label.toLowerCase());
}

export function getService(userId: string, id: string): ServiceRecord | null {
  return findServiceRow(userId, id);
}

export function listServices(userId: string, hostId?: string): ServiceRecord[] {
  return listServiceRows(userId, hostId);
}

export function deleteService(userId: string, id: string): boolean {
  return deleteServiceRow(userId, id);
}

function normalizedHeaders(request: ServiceRequest, port: number): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(request.headers)) {
    const name = key.toLowerCase();
    if (
      name === "host" ||
      name === "connection" ||
      name === "content-length" ||
      name === "transfer-encoding" ||
      name === "accept-encoding"
    ) {
      continue;
    }
    if (name.startsWith("cf-") || name.startsWith("x-forwarded-") || name === "cdn-loop") {
      continue;
    }
    if (name === "cookie") {
      const cleaned = stripHubAuthCookies(value);
      if (cleaned) headers.cookie = cleaned;
      continue;
    }
    headers[name] = value;
  }
  headers.host = `localhost:${port}`;
  headers["accept-encoding"] = "identity";
  headers.connection = "close";
  return headers;
}

const PROBE_PORT_SCRIPT = `
import sys, json, socket
port = int(sys.argv[1])
ok = False
for host in ("127.0.0.1", "::1"):
    try:
        with socket.create_connection((host, port), timeout=1.5):
            ok = True
            break
    except OSError:
        continue
print(json.dumps({"reachable": ok}))
`;

function probeTcpTarget(
  host: string,
  port: number,
  timeoutMs: number,
): Promise<{ reachable: boolean; latencyMs: number | null }> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.createConnection({ host, port });
    const finish = (reachable: boolean) => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve({
        reachable,
        latencyMs: reachable ? Math.max(0, Date.now() - startedAt) : null,
      });
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

/**
 * Checks whether a local loopback port accepts TCP connections, trying IPv4
 * `127.0.0.1` first and falling back to IPv6 `::1` for dev servers that bind
 * only to IPv6 loopback on Windows.
 */
export async function probeLoopbackPort(
  port: number,
  timeoutMs = 1_200,
): Promise<{ reachable: boolean; latencyMs: number | null; host: string | null }> {
  const ipv4 = await probeTcpTarget("127.0.0.1", port, timeoutMs);
  if (ipv4.reachable) {
    return { reachable: true, latencyMs: ipv4.latencyMs, host: "127.0.0.1" };
  }
  const ipv6 = await probeTcpTarget("::1", port, timeoutMs);
  if (ipv6.reachable) {
    return { reachable: true, latencyMs: ipv6.latencyMs, host: "::1" };
  }
  return { reachable: false, latencyMs: null, host: null };
}

function requestLocalLoopbackHost(
  host: string,
  port: number,
  request: ServiceRequest,
): Promise<ServiceResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host,
        port,
        method: request.method || "GET",
        path: request.path || "/",
        headers: normalizedHeaders(request, port),
        timeout: 25_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > MAX_RESPONSE) {
            res.destroy();
            reject(new Error("service response is too large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const headers: Array<[string, string]> = [];
          for (let index = 0; index < res.rawHeaders.length; index += 2) {
            headers.push([res.rawHeaders[index] ?? "", res.rawHeaders[index + 1] ?? ""]);
          }
          resolve({
            status: Number(res.statusCode ?? 502),
            headers,
            body: Buffer.concat(chunks),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`local service on port ${port} timed out`));
    });
    req.on("error", reject);
    if (request.body && request.body.byteLength > 0) {
      req.write(request.body);
    }
    req.end();
  });
}

async function fetchLocalLoopbackService(
  port: number,
  request: ServiceRequest,
): Promise<ServiceResponse> {
  try {
    return await requestLocalLoopbackHost("127.0.0.1", port, request);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ECONNREFUSED" || code === "EHOSTUNREACH") {
      try {
        return await requestLocalLoopbackHost("::1", port, request);
      } catch {
        throw new Error(
          `No service is listening on loopback port ${port} (connection refused).`,
        );
      }
    }
    throw error;
  }
}

export async function probeServiceStatus(
  userId: string,
  host: HostRow,
  service: ServiceRecord,
): Promise<ServiceStatusProbe> {
  const checkedAt = Date.now();
  if (host.config.kind === "local") {
    const probe = await probeLoopbackPort(service.port);
    return {
      serviceId: service.id,
      hostId: host.id,
      port: service.port,
      reachable: probe.reachable,
      state: probe.reachable ? "listening" : "unreachable",
      latencyMs: probe.latencyMs,
      checkedAt,
      detail: probe.reachable
        ? `Port ${service.port} is listening on ${probe.host ?? "127.0.0.1"}.`
        : `No process is listening on port ${service.port}. Start your local web server first.`,
    };
  }

  if (host.config.kind === "agent") {
    const startedAt = Date.now();
    try {
      await agentServiceForConfig(host.config, {
        port: service.port,
        method: "HEAD",
        path: "/",
        scheme: serviceLoopbackScheme(),
        headers: {
          host: `localhost:${service.port}`,
          connection: "close",
          "accept-encoding": "identity",
        },
        body: null,
      });
      return {
        serviceId: service.id,
        hostId: host.id,
        port: service.port,
        reachable: true,
        state: "listening",
        latencyMs: Math.max(0, Date.now() - startedAt),
        checkedAt,
        detail: `Port ${service.port} responded via agent host.`,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const isRefused = /ECONNREFUSED|connection refused|connect/i.test(message);
      const isOffline = /offline|not connected|unavailable|disconnected/i.test(message);
      return {
        serviceId: service.id,
        hostId: host.id,
        port: service.port,
        reachable: false,
        state: isOffline && !isRefused ? "host-offline" : "unreachable",
        latencyMs: null,
        checkedAt,
        detail: isRefused
          ? `No process is listening on port ${service.port}.`
          : message || `Could not reach port ${service.port}.`,
      };
    }
  }

  if (host.config.kind === "ssh" || host.config.kind === "ws") {
    const startedAt = Date.now();
    try {
      let exitCode = 0;
      let stdout = "";
      let stderr = "";
      const runProbeSsh = async () => {
        const res = await runRemotePython(
          host.config,
          runRemoteAsync,
          PROBE_PORT_SCRIPT,
          [String(service.port)],
          { timeoutMs: 5_000 },
        );
        exitCode = res.code ?? (res.ok ? 0 : 1);
        stdout = res.stdout;
        stderr = res.stderr;
      };
      if (host.config.kind === "ssh" && hostPrefersDirectSshExec(host.id)) {
        await runProbeSsh();
      } else {
        try {
          const connection = connectionFor(userId, host);
          const result = await connection.request<{
            exitCode?: number;
            stdout?: string;
            stderr?: string;
          }>(
            "command/exec",
            { command: ["python3", "-c", PROBE_PORT_SCRIPT, String(service.port)] },
            5_000,
          );
          exitCode = result.exitCode ?? 0;
          stdout = String(result.stdout ?? "");
          stderr = String(result.stderr ?? "");
          if (host.config.kind === "ssh" && exitCode !== 0 && isCommandExecSandboxError(stderr)) {
            markHostDirectSshExec(host.id);
            await runProbeSsh();
          }
        } catch (rpcErr) {
          if (host.config.kind !== "ssh") throw rpcErr;
          if (isCommandExecSandboxError((rpcErr as Error).message)) markHostDirectSshExec(host.id);
          await runProbeSsh();
        }
      }
      if (exitCode === 0) {
        const parsed = JSON.parse(stdout || "{}") as {
          reachable?: boolean;
        };
        const reachable = Boolean(parsed.reachable);
        return {
          serviceId: service.id,
          hostId: host.id,
          port: service.port,
          reachable,
          state: reachable ? "listening" : "unreachable",
          latencyMs: reachable ? Math.max(0, Date.now() - startedAt) : null,
          checkedAt,
          detail: reachable
            ? `Port ${service.port} is listening on remote host.`
            : `No process is listening on port ${service.port} on remote host.`,
        };
      }
      return {
        serviceId: service.id,
        hostId: host.id,
        port: service.port,
        reachable: false,
        state: "unreachable",
        latencyMs: null,
        checkedAt,
        detail: stderr.trim() || `Port ${service.port} check failed.`,
      };
    } catch (error) {
      return {
        serviceId: service.id,
        hostId: host.id,
        port: service.port,
        reachable: false,
        state: "host-offline",
        latencyMs: null,
        checkedAt,
        detail:
          error instanceof Error ? error.message : "Host is offline or unreachable.",
      };
    }
  }

  return {
    serviceId: service.id,
    hostId: host.id,
    port: service.port,
    reachable: false,
    state: "unsupported",
    latencyMs: null,
    checkedAt,
    detail: "Port probe is not supported for this Host kind.",
  };
}

/**
 * The remote app-server owns a Python interpreter on the machine that also
 * owns the dev service, so the request stays on loopback there. Local Hosts
 * dial loopback directly without requiring Python on Windows.
 */
export async function fetchService(
  userId: string,
  host: HostRow,
  service: ServiceRecord,
  request: ServiceRequest,
): Promise<ServiceResponse> {
  if ((request.body?.byteLength ?? 0) > MAX_BODY) {
    throw new Error("request body is too large");
  }
  if (host.config.kind === "local") {
    const response = await fetchLocalLoopbackService(service.port, request);
    touchServiceRow(service.id);
    return response;
  }
  const connection = connectionFor(userId, host);
  const spec = {
    port: service.port,
    method: request.method,
    path: request.path || "/",
    scheme: serviceLoopbackScheme(),
    headers: normalizedHeaders(request, service.port),
    body: request.body ? request.body.toString("base64") : null,
  };
  let parsed: {
    status?: number;
    headers?: Array<[string, string]>;
    body?: string;
  };
  if (host.config.kind === "agent") {
    parsed = (await agentServiceForConfig(host.config, spec)) as typeof parsed;
  } else {
    const encoded = Buffer.from(JSON.stringify(spec), "utf8").toString("base64");
    let exitCode = 0;
    let stdout = "";
    let stderr = "";
    const runProxySsh = async () => {
      const res = await runRemotePython(
        host.config,
        runRemoteAsync,
        PROXY_SCRIPT,
        [encoded],
        { timeoutMs: 40_000, limits: { stdoutLimitBytes: Math.ceil(MAX_RESPONSE * 1.5) } },
      );
      exitCode = res.code ?? (res.ok ? 0 : 1);
      stdout = res.stdout;
      stderr = res.stderr;
    };
    if (host.config.kind === "ssh" && hostPrefersDirectSshExec(host.id)) {
      await runProxySsh();
    } else {
      try {
        const result = await connection.request<{
          exitCode?: number;
          stdout?: string;
          stderr?: string;
        }>(
          "command/exec",
          { command: ["python3", "-c", PROXY_SCRIPT, encoded] },
          40_000,
        );
        exitCode = result.exitCode ?? 0;
        stdout = String(result.stdout ?? "");
        stderr = String(result.stderr ?? "");
        if (host.config.kind === "ssh" && exitCode !== 0 && isCommandExecSandboxError(stderr)) {
          markHostDirectSshExec(host.id);
          await runProxySsh();
        }
      } catch (rpcErr) {
        if (host.config.kind !== "ssh") throw rpcErr;
        if (isCommandExecSandboxError((rpcErr as Error).message)) markHostDirectSshExec(host.id);
        await runProxySsh();
      }
    }
    if (exitCode !== 0) {
      throw new Error(stderr.trim() || "remote service request failed");
    }
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new Error("remote service returned an invalid response");
    }
  }
  const body = Buffer.from(String(parsed.body ?? ""), "base64");
  if (body.byteLength > MAX_RESPONSE) throw new Error("service response is too large");
  touchServiceRow(service.id);
  return {
    status: Number(parsed.status ?? 502),
    headers: Array.isArray(parsed.headers)
      ? parsed.headers.map((entry) => [String(entry[0]), String(entry[1])])
      : [],
    body,
  };
}

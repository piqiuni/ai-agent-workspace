import crypto from "node:crypto";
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

/**
 * The remote app-server owns a Python interpreter on the machine that also
 * owns the dev service, so the request stays on loopback there.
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
    const result = await connection.request<{
      exitCode?: number;
      stdout?: string;
      stderr?: string;
    }>(
      "command/exec",
      { command: ["python3", "-c", PROXY_SCRIPT, encoded] },
      40_000,
    );
    if (result.exitCode !== 0) {
      throw new Error(result.stderr?.trim() || "remote service request failed");
    }
    try {
      parsed = JSON.parse(String(result.stdout ?? ""));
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

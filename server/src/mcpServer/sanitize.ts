import {
  pathBasenameLabel,
  redactSecretPatterns,
  redactSensitiveText,
} from "../sessions/redaction.js";
import {
  EXTERNAL_MCP_MAX_OUTPUT_BYTES,
  EXTERNAL_MCP_MAX_TEXT_CHARS,
  type ExternalMcpApprovalRecord,
  type ExternalMcpHostRecord,
  type ExternalMcpSessionSummaryRecord,
  type ExternalMcpTranscriptItemRecord,
  type ExternalMcpTranscriptTurnRecord,
  type ExternalMcpWorkspaceRecord,
} from "./types.js";

export { pathBasenameLabel, redactSecretPatterns };

export function redactExternalText(
  value: unknown,
  maxChars = EXTERNAL_MCP_MAX_TEXT_CHARS,
): string {
  return redactSensitiveText(value, maxChars);
}

export function sanitizeHost(host: ExternalMcpHostRecord): Record<string, unknown> {
  return {
    id: host.id,
    name: redactExternalText(host.name, 120),
    kind: host.kind,
    enabled: host.enabled,
    status: host.status,
    hostReachable: host.hostReachable,
    cliStatus: host.cliStatus,
    providers: host.providers.filter((p) => typeof p === "string").slice(0, 8),
    platform: host.platform,
    serverVersion: host.serverVersion ? redactExternalText(host.serverVersion, 80) : null,
    lastSeenAt: host.lastSeenAt,
    errorKind: host.errorKind,
    error: host.error ? redactExternalText(host.error, 240) : null,
  };
}

export function sanitizeWorkspace(workspace: ExternalMcpWorkspaceRecord): Record<string, unknown> {
  return {
    id: workspace.id,
    projectId: workspace.projectId,
    hostId: workspace.hostId,
    label: pathBasenameLabel(workspace.cwd) ?? "workspace",
    branch: workspace.branch ? redactExternalText(workspace.branch, 120) : null,
    kind: workspace.kind,
    parentWorkspaceId: workspace.parentWorkspaceId,
    createdAt: workspace.createdAt,
    updatedAt: workspace.updatedAt,
  };
}

export function sanitizeSessionSummary(session: ExternalMcpSessionSummaryRecord): Record<string, unknown> {
  return {
    id: session.id,
    provider: session.provider,
    title: redactExternalText(session.title, 200),
    cwdLabel: pathBasenameLabel(session.cwd),
    status: session.status,
    updatedAt: session.updatedAt,
  };
}

function sanitizeTranscriptItem(item: ExternalMcpTranscriptItemRecord): Record<string, unknown> {
  const out: Record<string, unknown> = { type: item.type };
  if (item.id) out.id = item.id;
  if (item.role) out.role = item.role;
  if (item.name) out.name = redactExternalText(item.name, 120);
  if (item.status) out.status = item.status;
  if (typeof item.text === "string") out.text = redactExternalText(item.text, EXTERNAL_MCP_MAX_TEXT_CHARS);
  if (typeof item.output === "string") out.output = redactExternalText(item.output, 2048);
  return out;
}

export function sanitizeTranscriptTurn(turn: ExternalMcpTranscriptTurnRecord): Record<string, unknown> {
  return {
    id: turn.id,
    status: turn.status,
    items: turn.items.slice(0, 40).map(sanitizeTranscriptItem),
  };
}

export function sanitizeApproval(entry: ExternalMcpApprovalRecord): Record<string, unknown> {
  return {
    id: entry.id,
    hostId: entry.hostId,
    sessionId: entry.sessionId,
    method: redactExternalText(entry.method, 100),
    reason: entry.reason ? redactExternalText(entry.reason, 400) : null,
    summary: entry.summary ? redactExternalText(entry.summary, 400) : null,
    options: entry.options.slice(0, 10).map((opt) => ({
      id: redactExternalText(opt.id, 80),
      label: redactExternalText(opt.label, 120),
    })),
    createdAt: entry.createdAt,
  };
}

export function boundOutputPayload(
  payload: Record<string, unknown>,
  maxBytes = EXTERNAL_MCP_MAX_OUTPUT_BYTES,
): Record<string, unknown> {
  const serializedBytes = (value: Record<string, unknown>) =>
    Buffer.byteLength(JSON.stringify(value), "utf8");
  if (serializedBytes(payload) <= maxBytes) return payload;

  const working: Record<string, unknown> = { ...payload, truncated: true, maxBytes };
  const shrinkableKeys = ["turns", "sessions", "workspaces", "hosts", "approvals", "warnings"];
  for (const key of shrinkableKeys) {
    const arr = working[key];
    if (!Array.isArray(arr)) continue;
    let copy = [...arr];
    while (copy.length > 0 && serializedBytes({ ...working, [key]: copy }) > maxBytes) {
      const nextLen = copy.length > 8 ? Math.floor(copy.length * 0.65) : copy.length - 1;
      copy = copy.slice(0, nextLen);
    }
    working[key] = copy;
    if (serializedBytes(working) <= maxBytes) return working;
  }

  for (const [key, value] of Object.entries(working)) {
    if (typeof value === "string" && value.length > 256) {
      working[key] = `${value.slice(0, 256)}…[truncated]`;
    }
  }
  return serializedBytes(working) <= maxBytes
    ? working
    : { truncated: true, maxBytes, summary: "output exceeded maximum size limit" };
}

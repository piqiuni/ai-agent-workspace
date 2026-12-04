import {
  ACP_REQUEST_PREFIX,
  MAX_PERMISSION_OPTIONS,
  type AcpPendingPermission,
  type JsonRpcMessage,
  fail,
  text,
} from "./types.js";
import {
  listAcpSessionsForHost,
  type AcpSessionState,
} from "./sessionStore.js";
import { notify, updateStatus } from "./projection.js";

function permissionTitle(params: Record<string, unknown>): string {
  const toolCall =
    params.toolCall && typeof params.toolCall === "object"
      ? (params.toolCall as Record<string, unknown>)
      : null;
  return (
    text(toolCall?.title) ||
    text(toolCall?.toolCallId) ||
    "ACP tool permission"
  );
}

function permissionOptions(params: Record<string, unknown>): Array<{
  optionId: string;
  name: string;
  kind: string;
}> {
  const rawOptions = Array.isArray(params.options) ? params.options : [];
  const options: Array<{ optionId: string; name: string; kind: string }> = [];
  for (const entry of rawOptions.slice(0, MAX_PERMISSION_OPTIONS)) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const optionId = text(record.optionId);
    if (!optionId) continue;
    options.push({
      optionId,
      name: text(record.name) || optionId,
      kind: text(record.kind) || "other",
    });
  }
  return options;
}

export function handleAgentRequest(
  state: AcpSessionState,
  message: JsonRpcMessage,
): void {
  if (message.method !== "session/request_permission") {
    if (message.id !== undefined) {
      state.adapter.respondError(message.id, -32601, `unsupported client request: ${message.method}`);
    }
    return;
  }
  if (message.id === undefined) return;
  const params = message.params ?? {};
  const publicId = `${ACP_REQUEST_PREFIX}${state.acpSessionId}:${String(message.id)}`;
  const toolCall =
    params.toolCall && typeof params.toolCall === "object"
      ? (params.toolCall as Record<string, unknown>)
      : null;
  const pending: AcpPendingPermission = {
    requestId: publicId,
    agentRequestId: message.id,
    sessionId: state.acpSessionId,
    canonicalSessionId: state.canonicalId,
    hostId: state.hostId,
    title: permissionTitle(params),
    toolCallId: text(toolCall?.toolCallId) || null,
    options: permissionOptions(params),
    at: Date.now(),
  };
  state.pendingPermissions.set(publicId, pending);
  state.updatedAt = Date.now();
  updateStatus(state, "waiting");
  notify(state, "request", {
    id: publicId,
    method: "session/request_permission",
    params: {
      threadId: state.canonicalId,
      reason: pending.title,
      toolCallId: pending.toolCallId,
      options: pending.options,
    },
    at: pending.at,
  });
}

export function pendingAcpPermissionsFor(
  userId: string,
  hostId: string,
): AcpPendingPermission[] {
  return listAcpSessionsForHost(userId, hostId).flatMap((state) =>
    [...state.pendingPermissions.values()],
  );
}

export function acpPermissionFor(
  userId: string,
  hostId: string,
  requestId: string,
  canonicalSessionId?: string,
): { state: AcpSessionState; pending: AcpPendingPermission } | null {
  for (const state of listAcpSessionsForHost(userId, hostId)) {
    if (canonicalSessionId && state.canonicalId !== canonicalSessionId) continue;
    const pending = state.pendingPermissions.get(requestId);
    if (pending) return { state, pending };
  }
  return null;
}

/**
 * Decisions use the existing workbench vocabulary. ACP's remembered choices are
 * selected only when the agent offered the matching option kind.
 */
export function respondAcpPermission(
  userId: string,
  hostId: string,
  requestId: string,
  decision: string,
  canonicalSessionId?: string,
): "ok" | "stale" {
  const found = acpPermissionFor(userId, hostId, requestId, canonicalSessionId);
  if (!found) return "stale";
  const { state, pending } = found;
  if (decision === "abort") {
    state.adapter.respond(pending.agentRequestId, {
      outcome: { outcome: "cancelled" },
    });
  } else {
    const preferred =
      decision === "approved_for_session"
        ? ["allow_always", "allow_once"]
        : decision === "approved"
          ? ["allow_once", "allow_always"]
          : decision === "denied"
            ? ["reject_once", "reject_always"]
            : [];
    const selected =
      preferred
        .map((kind) => pending.options.find((option) => option.kind === kind))
        .find(Boolean) ?? null;
    if (!selected) {
      fail(409, "conflict", "ACP did not offer a compatible permission option");
    }
    state.adapter.respond(pending.agentRequestId, {
      outcome: { outcome: "selected", optionId: selected.optionId },
    });
  }
  state.pendingPermissions.delete(requestId);
  state.updatedAt = Date.now();
  notify(state, "request-invalidated", { id: requestId });
  if (state.pendingPermissions.size === 0 && state.status === "waiting") {
    updateStatus(state, "running");
  }
  return "ok";
}

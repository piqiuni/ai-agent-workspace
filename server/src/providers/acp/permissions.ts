import {
  ACP_REQUEST_PREFIX,
  MAX_PERMISSION_OPTIONS,
  acpPermissionOptionScope,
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

const responsesInFlight = new WeakMap<AcpSessionState, Set<string>>();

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
  scope: ReturnType<typeof acpPermissionOptionScope>;
}> {
  const rawOptions = Array.isArray(params.options) ? params.options : [];
  const options: Array<{
    optionId: string;
    name: string;
    kind: string;
    scope: ReturnType<typeof acpPermissionOptionScope>;
  }> = [];
  for (const entry of rawOptions.slice(0, MAX_PERMISSION_OPTIONS)) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const optionId = text(record.optionId);
    if (!optionId) continue;
    const kind = text(record.kind) || "other";
    options.push({
      optionId,
      name: text(record.name) || optionId,
      kind,
      scope: acpPermissionOptionScope(kind, record.scope),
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
export type AcpPermissionResponseOutcome = "ok" | "stale" | "outcome_unknown";

export async function respondAcpPermission(
  userId: string,
  hostId: string,
  requestId: string,
  decision: string,
  canonicalSessionId?: string,
): Promise<AcpPermissionResponseOutcome> {
  const found = acpPermissionFor(userId, hostId, requestId, canonicalSessionId);
  if (!found) return "stale";
  const { state, pending } = found;
  if (decision === "abort") {
    return dispatchPermission(state, pending, requestId, {
      outcome: { outcome: "cancelled" },
    });
  }
  const preferred =
    decision === "approved_for_session"
      ? ["allow_always"]
      : decision === "approved"
        ? ["allow_once"]
        : decision === "denied"
          ? ["reject_once"]
          : [];
  const selected =
    preferred
      .map((kind) => pending.options.find((option) => option.kind === kind))
      .find(Boolean) ?? null;
  if (!selected) {
    fail(409, "conflict", "ACP did not offer a compatible permission option");
  }
  return dispatchPermission(state, pending, requestId, {
    outcome: { outcome: "selected", optionId: selected.optionId },
  });
}

export async function respondAcpPermissionOption(
  userId: string,
  hostId: string,
  requestId: string,
  optionId: string,
  canonicalSessionId?: string,
): Promise<AcpPermissionResponseOutcome> {
  const found = acpPermissionFor(userId, hostId, requestId, canonicalSessionId);
  if (!found) return "stale";
  const { state, pending } = found;
  if (typeof optionId !== "string" || optionId.length === 0 || optionId.length > 240) {
    fail(400, "validation_failed", "ACP permission option is invalid");
  }
  const selected = pending.options.find((option) => option.optionId === optionId);
  if (!selected) {
    fail(409, "conflict", "ACP did not offer the requested permission option");
  }
  return dispatchPermission(state, pending, requestId, {
    outcome: { outcome: "selected", optionId: selected.optionId },
  });
}

async function dispatchPermission(
  state: AcpSessionState,
  pending: AcpPendingPermission,
  requestId: string,
  result: unknown,
): Promise<AcpPermissionResponseOutcome> {
  const active = responsesInFlight.get(state) ?? new Set<string>();
  if (active.has(requestId)) return "outcome_unknown";
  active.add(requestId);
  responsesInFlight.set(state, active);
  try {
    if (!(await state.adapter.respond(pending.agentRequestId, result))) {
      return "outcome_unknown";
    }
    state.pendingPermissions.delete(requestId);
    state.updatedAt = Date.now();
    notify(state, "request-invalidated", { id: requestId });
    if (state.pendingPermissions.size === 0 && state.status === "waiting") {
      updateStatus(state, "running");
    }
    return "ok";
  } finally {
    active.delete(requestId);
    if (active.size === 0 && responsesInFlight.get(state) === active) {
      responsesInFlight.delete(state);
    }
  }
}

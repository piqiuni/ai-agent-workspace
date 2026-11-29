import type { PendingRequest } from "./rpc/host-connection.js";
import type { ServerRequest } from "./rpc/transport.js";
import type { CodexHandoffState } from "./codexInput.js";

export const REQUEST_CATEGORIES = [
  "approval",
  "user-input",
  "elicitation",
  "tool",
  "auth",
  "attestation",
  "other",
] as const;

export type RequestCategory = (typeof REQUEST_CATEGORIES)[number];

type ServerRequestMethod = ServerRequest["method"];

/**
 * The app-server protocol currently publishes exactly these client requests.
 * Unknown methods remain `other`; a new Provider method is never guessed into
 * an approval just because its name contains "request".
 */
const CATEGORY_BY_METHOD: Readonly<Record<ServerRequestMethod, RequestCategory>> = {
  "item/commandExecution/requestApproval": "approval",
  "item/fileChange/requestApproval": "approval",
  "item/permissions/requestApproval": "approval",
  applyPatchApproval: "approval",
  execCommandApproval: "approval",
  "item/tool/requestUserInput": "user-input",
  "mcpServer/elicitation/request": "elicitation",
  "item/tool/call": "tool",
  "account/chatgptAuthTokens/refresh": "auth",
  "attestation/generate": "attestation",
};

export interface RequestInventoryItem {
  id: string;
  method: string;
  category: RequestCategory;
  threadId: string | null;
  at: number | null;
}

export interface RequestInventory {
  total: number;
  byCategory: Record<RequestCategory, number>;
  byMethod: Record<string, number>;
  items: RequestInventoryItem[];
}

export interface CodexInputSnapshot {
  managed: boolean;
  channel: "structured" | "pty" | null;
  state: string;
  operationId?: string;
}

export type HandoffBlockerCode =
  | "input_unmanaged"
  | "input_outcome_unknown"
  | "input_control_busy"
  | "active_turn"
  | "queued_input"
  | "pending_requests";

export interface HandoffBlocker {
  code: HandoffBlockerCode;
  message: string;
  requestIds?: string[];
}

export interface HandoffDiagnosis {
  threadId: string;
  readOnly: true;
  connected: boolean;
  hostStatus: string;
  activeTurn: boolean;
  queuedInput: boolean;
  pendingApprovals: boolean;
  pendingRequests: RequestInventory;
  inputControl: CodexInputSnapshot;
  blockers: HandoffBlocker[];
  handoffReady: boolean;
}

export function classifyServerRequest(method: string): RequestCategory {
  if (!Object.hasOwn(CATEGORY_BY_METHOD, method)) return "other";
  return CATEGORY_BY_METHOD[method as ServerRequestMethod] ?? "other";
}

export function buildRequestInventory(requests: readonly PendingRequest[]): RequestInventory {
  const byCategory = Object.fromEntries(
    REQUEST_CATEGORIES.map((category) => [category, 0]),
  ) as Record<RequestCategory, number>;
  const byMethod: Record<string, number> = {};
  const items: RequestInventoryItem[] = [];

  for (const request of requests) {
    const category = classifyServerRequest(request.method);
    byCategory[category] += 1;
    byMethod[request.method] = (byMethod[request.method] ?? 0) + 1;
    const threadId =
      typeof request.params.threadId === "string" && request.params.threadId
        ? request.params.threadId
        : null;
    items.push({
      id: String(request.id),
      method: request.method,
      category,
      threadId,
      at: typeof request.at === "number" && Number.isFinite(request.at) ? request.at : null,
    });
  }

  return { total: requests.length, byCategory, byMethod, items };
}

export function buildHandoffDiagnosis(options: {
  threadId: string;
  state: CodexHandoffState;
  requests: readonly PendingRequest[];
  inputControl: CodexInputSnapshot;
  connected: boolean;
  hostStatus: string;
}): HandoffDiagnosis {
  const pendingRequests = buildRequestInventory(options.requests);
  const blockers: HandoffBlocker[] = [];

  if (!options.inputControl.managed) {
    blockers.push({
      code: "input_unmanaged",
      message: "Only Gateway-managed Codex sessions can transfer input control",
    });
  } else if (options.inputControl.state === "outcome_unknown") {
    blockers.push({
      code: "input_outcome_unknown",
      message: "The previous input may have reached the Provider; reconcile it before handoff",
    });
  } else if (options.inputControl.state !== "ready") {
    blockers.push({
      code: "input_control_busy",
      message: "Session input control is busy or changing",
    });
  }

  if (options.state.activeTurn) {
    blockers.push({ code: "active_turn", message: "Codex still has an active turn" });
  }
  if (options.state.queuedInput) {
    blockers.push({ code: "queued_input", message: "Codex still has queued input" });
  }
  if (pendingRequests.total > 0) {
    blockers.push({
      code: "pending_requests",
      message: `${pendingRequests.total} pending request${pendingRequests.total === 1 ? "" : "s"} need a response`,
      requestIds: pendingRequests.items.map((item) => item.id),
    });
  }

  return {
    threadId: options.threadId,
    readOnly: true,
    connected: options.connected,
    hostStatus: options.hostStatus,
    activeTurn: options.state.activeTurn,
    queuedInput: options.state.queuedInput,
    pendingApprovals: options.state.pendingApprovals,
    pendingRequests,
    inputControl: options.inputControl,
    blockers,
    handoffReady: blockers.length === 0,
  };
}

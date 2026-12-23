import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  validateResponse,
  type ProtocolMessage,
  type Response,
} from "@sovrel/mobile-contracts";

import {
  InboxController,
  MemoryInboxRecoveryStore,
} from "../../mobile/src/features/inbox/inboxController";
import { createRealInboxGatewayClient } from "../../mobile/src/features/inbox/realGatewayClient";
import type { MobileInboxItem } from "../../mobile/src/features/inbox/types";
import { ProtocolAdapterError } from "../../mobile/src/transport/e2eeContracts";
import type { HostRow, WorkspaceRow } from "../src/db.js";
import { createGatewayMobileInboxAuthority } from "../src/mobile/inbox/authority.js";
import { MobileProtocolRegistry } from "../src/mobile/protocol/capabilities.js";
import { createMobileProtocolConnection } from "../src/mobile/protocol/connection.js";
import { registerMobileInboxProtocol } from "../src/mobile/protocol/inboxAdapter.js";
import { gatewaySessionId } from "../src/mobile/protocol/sessionProjection.js";
import { SqliteMobileOperationLedger } from "../src/mobile/protocol/sqliteOperationLedger.js";
import type {
  MobileAuthContext,
  MobileProtocolConnection,
} from "../src/mobile/protocol/types.js";
import type { PendingRequest } from "../src/rpc/host-connection.js";

const NOW = 1_800_000_000_000;
const USER_ID = "64b000000000000000000002";
const DEVICE_ID = "dev:v1:55555555-5555-4555-8555-555555555555";
const GATEWAY_ID = "gw-inbox-integration";
const HOST_ID = "host-inbox-integration";
const WORKSPACE_ID = "workspace-inbox-integration";
const NATIVE_THREAD = "thread-inbox-integration";
const CODEX_SESSION_ID = gatewaySessionId(HOST_ID, "codex", NATIVE_THREAD);
const OP_APPROVE = "20000000-0000-4000-8000-000000000001";
const OP_RESPOND = "20000000-0000-4000-8000-000000000002";
const OP_UNKNOWN = "20000000-0000-4000-8000-000000000003";
const HELLO_ID = "20000000-0000-4000-8000-000000000099";

const HOST: HostRow = {
  id: HOST_ID,
  userId: USER_ID,
  config: { name: "Isolated Gateway Host", kind: "local" },
  createdAt: NOW - 10_000,
  updatedAt: NOW - 10_000,
};

const WORKSPACE: WorkspaceRow = {
  id: WORKSPACE_ID,
  userId: USER_ID,
  projectId: null,
  hostId: HOST_ID,
  cwd: "C:\\isolated\\inbox-integration",
  branch: "feat/inbox-integration",
  kind: "worktree",
  parentWorkspaceId: null,
  createdAt: NOW - 10_000,
  updatedAt: NOW - 10_000,
};

function approvalRequest(): PendingRequest {
  return {
    id: "integration-approval",
    hostId: HOST_ID,
    userId: USER_ID,
    method: "item/commandExecution/requestApproval",
    params: {
      threadId: NATIVE_THREAD,
      turnId: "turn-integration",
      itemId: "command-integration",
      reason: "Review the reversible integration test request",
    },
    at: NOW - 100,
  };
}

function userInputRequest(): PendingRequest {
  return {
    id: "integration-input",
    hostId: HOST_ID,
    userId: USER_ID,
    method: "item/tool/requestUserInput",
    params: {
      threadId: NATIVE_THREAD,
      turnId: "turn-integration",
      itemId: "input-integration",
      isBlocking: true,
      questions: [
        {
          id: "scope",
          header: "Scope",
          question: "Choose an isolated scope",
          isOther: false,
          isSecret: false,
          options: [
            { label: "Staging", description: "Isolated staging fixture" },
            { label: "Workspace", description: "Isolated workspace fixture" },
          ],
        },
        {
          id: "note",
          header: "Note",
          question: "Add a note",
          isOther: false,
          isSecret: true,
        },
      ],
    },
    at: NOW - 80,
  };
}

interface IntegrationHarness {
  readonly database: DatabaseSync;
  readonly ledger: SqliteMobileOperationLedger;
  readonly registry: MobileProtocolRegistry;
  readonly requests: PendingRequest[];
  readonly dispatches: Array<{ requestId: string; result: unknown }>;
  dispatchOutcome: "accepted" | "outcome_unknown";
  close(): void;
}

function createHarness(
  requests: readonly PendingRequest[],
  options: { readonly dispatchOutcome?: "accepted" | "outcome_unknown" } = {},
): IntegrationHarness {
  const database = new DatabaseSync(":memory:");
  const ledger = new SqliteMobileOperationLedger(database);
  const registry = new MobileProtocolRegistry();
  const state = {
    requests: [...requests],
    dispatches: [] as Array<{ requestId: string; result: unknown }>,
    dispatchOutcome: options.dispatchOutcome ?? "accepted",
  };
  const grants = [
    {
      id: "read-gateway",
      deviceId: DEVICE_ID,
      userId: USER_ID,
      capability: "approvals.read" as const,
      resource: { kind: "gateway" as const, id: GATEWAY_ID },
      constraints: {},
      grantRevision: 1,
      createdAt: NOW - 10_000,
      revokedAt: null,
    },
    {
      id: "decide-conversation",
      deviceId: DEVICE_ID,
      userId: USER_ID,
      capability: "approvals.decide" as const,
      resource: {
        kind: "conversation" as const,
        id: CODEX_SESSION_ID,
      },
      constraints: {},
      grantRevision: 1,
      createdAt: NOW - 10_000,
      revokedAt: null,
    },
    {
      id: "respond-conversation",
      deviceId: DEVICE_ID,
      userId: USER_ID,
      capability: "user_input.respond" as const,
      resource: {
        kind: "conversation" as const,
        id: CODEX_SESSION_ID,
      },
      constraints: {},
      grantRevision: 1,
      createdAt: NOW - 10_000,
      revokedAt: null,
    },
  ];
  const authority = createGatewayMobileInboxAuthority({
    identityRepository: { listActiveGrants: () => grants },
    gatewayId: GATEWAY_ID,
    now: () => NOW,
    listHosts: () => [HOST],
    listWorkspaces: () => [WORKSPACE],
    listProjects: () => [],
    discoverIndexedSessions: (async () => ({
      sessions: [
        {
          hostId: HOST_ID,
          workspaceId: WORKSPACE_ID,
          provider: "codex",
          nativeId: NATIVE_THREAD,
          title: "Inbox integration",
          status: "waiting",
          updatedAt: NOW,
        },
      ],
      warnings: [],
    })) as never,
    pendingRequestsSnapshotFor: () => ({
      requests: [...state.requests],
      connected: true,
      hostStatus: "online",
    }),
    pendingAcpPermissionsFor: () => [],
    respondToRequest: (_userId, _hostId, requestId, result) => {
      state.dispatches.push({ requestId, result });
      if (state.dispatchOutcome === "outcome_unknown") {
        state.requests.splice(
          0,
          state.requests.length,
          ...state.requests.filter((request) => request.id !== requestId),
        );
        return "outcome_unknown";
      }
      state.requests.splice(
        0,
        state.requests.length,
        ...state.requests.filter((request) => request.id !== requestId),
      );
      return "accepted";
    },
    respondAcpPermissionOption: async () => "stale",
    assertStructuredApprovalOwner: () => undefined,
  });
  registerMobileInboxProtocol(registry, authority);
  return {
    database,
    ledger,
    registry,
    requests: state.requests,
    dispatches: state.dispatches,
    get dispatchOutcome() {
      return state.dispatchOutcome;
    },
    set dispatchOutcome(value) {
      state.dispatchOutcome = value;
    },
    close() {
      database.close();
    },
  };
}

class GatewayBridge {
  readonly delivered: ProtocolMessage[] = [];
  private sequence = 500;
  readonly connection: MobileProtocolConnection;

  constructor(
    private readonly harness: IntegrationHarness,
  ) {
    const auth: MobileAuthContext = {
      userId: USER_ID,
      deviceId: DEVICE_ID,
      grantRevision: "1",
      grants: ["approvals.read", "approvals.decide", "user_input.respond"],
    };
    this.connection = createMobileProtocolConnection({
      enabled: true,
      send: (message) => {
        this.delivered.push(message);
      },
      auth,
      gatewayVersion: "0.1.73-test",
      registry: harness.registry,
      operationLedger: harness.ledger,
      now: () => NOW,
      randomUUID: () => this.uuid(),
    });
  }

  private uuid(): string {
    this.sequence += 1;
    return `00000000-0000-4000-8000-${this.sequence.toString(16).padStart(12, "0")}`;
  }

  async hello(): Promise<void> {
    await this.connection.receive({
      v: 1,
      type: "hello",
      clientRequestId: HELLO_ID,
      protocolVersions: [1],
      client: { platform: "ios", appVersion: "1.0.0-test" },
    });
  }

  request = async (
    method: string,
    params: Readonly<Record<string, unknown>>,
    options?: { readonly operationId?: string },
  ): Promise<unknown> => {
    const requestId = this.uuid();
    await this.connection.receive({
      v: 1,
      type: "request",
      requestId,
      method,
      params: { ...params },
      ...(options?.operationId ? { operationId: options.operationId } : {}),
    });
    const response = [...this.delivered]
      .reverse()
      .find(
        (message): message is Response =>
          message.type === "response" && message.replyTo === requestId,
      );
    assert.ok(response, `missing ${method} response`);
    assert.equal(validateResponse(response).ok, true);
    if (!response.ok) {
      throw new ProtocolAdapterError("protocol_failed", {
        protocolCode: response.error.code,
        messageKey: response.error.messageKey,
        safeToRetrySameOperation: response.error.safeToRetrySameOperation,
      });
    }
    return response.result;
  };

  async close(): Promise<void> {
    await this.connection.close("test_complete");
  }
}

const confirmation = {
  async confirm() {
    return { approved: true, evidence: "synthetic-local-confirmation" };
  },
};

test("mobile Inbox confirm, reject and form response use real isolated Gateway receipts", async () => {
  const harness = createHarness([approvalRequest(), userInputRequest()]);
  const bridge = new GatewayBridge(harness);
  const controller = new InboxController({
    client: createRealInboxGatewayClient({
      mode: "real-ready",
      request: bridge.request,
    } as never),
    confirmation,
    recovery: new MemoryInboxRecoveryStore(),
    now: () => NOW,
  });
  try {
    await bridge.hello();
    await controller.load();
    const loaded = controller.getState();
    assert.equal(loaded.phase, "ready");
    assert.equal(loaded.items.length, 2);
    const approval = loaded.items.find((item) => item.kind === "approval")!;
    const input = loaded.items.find((item) => item.kind === "user-input")!;
    assert.deepEqual(approval.allowedActions, ["approve", "deny"]);
    assert.deepEqual(input.allowedActions, ["respond"]);

    const approved = await controller.submit({
      operationId: OP_APPROVE,
      itemId: approval.id,
      expectedRevision: approval.revision,
      action: "approve",
      values: {},
    });
    assert.equal(approved.ok, true);
    assert.equal(controller.getState().items.find((item) => item.id === approval.id)?.status, "resolved");
    assert.deepEqual(harness.dispatches[0], {
      requestId: "integration-approval",
      result: { decision: "accept" },
    });
    assert.equal(harness.requests.some((request) => request.id === "integration-approval"), false);

    const privateProbe = "synthetic-private-mobile-answer";
    const responded = await controller.submit({
      operationId: OP_RESPOND,
      itemId: input.id,
      expectedRevision: input.revision,
      action: "respond",
      values: {
        scope: "option-2",
        note: privateProbe,
      },
    });
    assert.equal(responded.ok, true);
    assert.equal(controller.getState().items.find((item) => item.id === input.id)?.status, "resolved");
    assert.equal(harness.dispatches.length, 2);
    assert.deepEqual(harness.dispatches[1]?.result, {
      answers: {
        scope: { answers: ["Workspace"] },
        note: { answers: [privateProbe] },
      },
    });
    const finalReceipt = JSON.stringify(
      bridge.delivered.filter((message) => message.type === "response").at(-1),
    );
    assert.equal(finalReceipt.includes(privateProbe), false);
    assert.equal(harness.requests.length, 0);
  } finally {
    await controller.dispose();
    await bridge.close();
    harness.close();
  }
});

test("mobile Inbox unknown result survives reconnect without a duplicate Gateway dispatch", async () => {
  const harness = createHarness([approvalRequest()], {
    dispatchOutcome: "outcome_unknown",
  });
  const firstBridge = new GatewayBridge(harness);
  const recovery = new MemoryInboxRecoveryStore();
  let unknownItem: MobileInboxItem | null = null;
  const controller = new InboxController({
    client: createRealInboxGatewayClient({
      mode: "real-ready",
      request: firstBridge.request,
    } as never),
    confirmation,
    recovery,
    now: () => NOW,
  });
  try {
    await firstBridge.hello();
    await controller.load();
    const item = controller.getState().items[0]!;
    unknownItem = item;
    const result = await controller.submit({
      operationId: OP_UNKNOWN,
      itemId: item.id,
      expectedRevision: item.revision,
      action: "approve",
      values: {},
    });
    assert.equal(result.reason, "outcome_unknown");
    assert.equal(controller.getState().items[0]?.status, "outcome_unknown");
    assert.equal(harness.dispatches.length, 1);
  } finally {
    await controller.dispose();
    await firstBridge.close();
  }

  const secondBridge = new GatewayBridge(harness);
  const restored = new InboxController({
    client: createRealInboxGatewayClient({
      mode: "real-ready",
      request: secondBridge.request,
    } as never),
    confirmation,
    recovery,
    now: () => NOW,
  });
  try {
    await secondBridge.hello();
    await restored.load();
    assert.equal(restored.getState().items.length, 0);
    const blocked = await restored.submit({
      operationId: OP_RESPOND,
      itemId: unknownItem!.id,
      expectedRevision: unknownItem!.revision,
      action: "approve",
      values: {},
    });
    assert.equal(blocked.ok, false);
    assert.equal(harness.dispatches.length, 1);
  } finally {
    await restored.dispose();
    await secondBridge.close();
    harness.close();
  }
});

test("mobile Inbox lost receipt reconciles from the durable Gateway ledger on a fresh connection without replay", async () => {
  const harness = createHarness([approvalRequest()]);
  const firstBridge = new GatewayBridge(harness);
  const recovery = new MemoryInboxRecoveryStore();
  const losingRequest = async (
    method: string,
    params: Readonly<Record<string, unknown>>,
    options?: { readonly operationId?: string },
  ): Promise<unknown> => {
    const result = await firstBridge.request(method, params, options);
    if (method === "inbox.decide") throw new Error("lost response after dispatch");
    return result;
  };
  const controller = new InboxController({
    client: createRealInboxGatewayClient({
      mode: "real-ready",
      request: losingRequest,
    } as never),
    confirmation,
    recovery,
    now: () => NOW,
  });
  let unknownItem: MobileInboxItem | null = null;
  try {
    await firstBridge.hello();
    await controller.load();
    unknownItem = controller.getState().items[0]!;
    const result = await controller.submit({
      operationId: OP_UNKNOWN,
      itemId: unknownItem.id,
      expectedRevision: unknownItem.revision,
      action: "approve",
      values: {},
    });
    assert.equal(result.reason, "outcome_unknown");
    assert.equal(harness.dispatches.length, 1);
    assert.equal(recovery.read()[0]?.status, "outcome_unknown");
  } finally {
    await controller.dispose();
    await firstBridge.close();
  }

  const secondBridge = new GatewayBridge(harness);
  const restored = new InboxController({
    client: createRealInboxGatewayClient({
      mode: "real-ready",
      request: secondBridge.request,
    } as never),
    confirmation,
    recovery,
    now: () => NOW,
  });
  try {
    await secondBridge.hello();
    await restored.load();
    assert.equal(harness.dispatches.length, 1);
    assert.deepEqual(recovery.read(), []);
    assert.equal(restored.getState().items.length, 0);
    const blocked = await restored.submit({
      operationId: "66666666-6666-4666-8666-666666666666",
      itemId: unknownItem!.id,
      expectedRevision: unknownItem!.revision,
      action: "approve",
      values: {},
    });
    assert.equal(blocked.ok, false);
    assert.equal(harness.dispatches.length, 1);
  } finally {
    await restored.dispose();
    await secondBridge.close();
    harness.close();
  }
});

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  validateResponse,
  type ProtocolMessage,
  type Response,
} from "@sovrel/mobile-contracts";

import type { HostRow, WorkspaceRow } from "../src/db.js";
import type {
  MobileCapability,
  MobileGrantConstraints,
  MobileResourceRef,
  StoredMobileGrant,
} from "../src/mobile/identity/types.js";
import {
  createGatewayMobileInboxAuthority,
} from "../src/mobile/inbox/authority.js";
import { MobileInboxAuthorityError } from "../src/mobile/inbox/types.js";
import { createMobileGatewayRuntime } from "../src/mobile/gateway/runtime.js";
import {
  createProductionMobileGatewayRuntime,
} from "../src/mobile/gateway/startup.js";
import type {
  GatewayNoiseEngine,
  GatewayNoiseHandshake,
} from "../src/mobile/gateway/noiseTransport.js";
import { MobileProtocolRegistry } from "../src/mobile/protocol/capabilities.js";
import { createMobileProtocolConnection } from "../src/mobile/protocol/connection.js";
import { registerMobileInboxProtocol } from "../src/mobile/protocol/inboxAdapter.js";
import { gatewaySessionId } from "../src/mobile/protocol/sessionProjection.js";
import { SqliteMobileOperationLedger } from "../src/mobile/protocol/sqliteOperationLedger.js";
import type {
  MobileAuthContext,
  MobileProtocolConnection,
} from "../src/mobile/protocol/types.js";
import type { AcpPendingPermission } from "../src/providers/acp/types.js";
import type { PendingRequest } from "../src/rpc/host-connection.js";

const NOW = 1_800_000_000_000;
const USER_ID = "64b000000000000000000001";
const DEVICE_ID = "dev:v1:44444444-4444-4444-8444-444444444444";
const GATEWAY_ID = "gw-inbox-test";
const HOST_ID = "host-inbox-test";
const WORKSPACE_ID = "workspace-inbox-test";
const CODEX_NATIVE = "thread-codex-inbox";
const ACP_NATIVE = "agy-thread-inbox";
const ACP_CANONICAL = `agy:${ACP_NATIVE}`;
const CODEX_SESSION_ID = gatewaySessionId(HOST_ID, "codex", CODEX_NATIVE);
const ACP_SESSION_ID = gatewaySessionId(HOST_ID, "agy", ACP_NATIVE);
const APPROVAL_ID = "req-approval-1";
const USER_INPUT_ID = "req-input-1";
const ACP_REQUEST_ID = "acp-request-1";

const OP_DECIDE = "00000000-0000-4000-8000-000000000101";
const OP_DECIDE_OTHER = "00000000-0000-4000-8000-000000000102";
const OP_RESPOND = "00000000-0000-4000-8000-000000000103";
const OP_RESPOND_INVALID = "00000000-0000-4000-8000-000000000104";
const OP_UNKNOWN = "00000000-0000-4000-8000-000000000105";
const OP_RESPOND_BLANK = "00000000-0000-4000-8000-000000000107";
const OP_DECIDE_GENERIC = "00000000-0000-4000-8000-000000000108";
const HELLO_ID = "00000000-0000-4000-8000-000000000200";

const HOST: HostRow = {
  id: HOST_ID,
  userId: USER_ID,
  config: { name: "Studio PC", kind: "local" },
  createdAt: NOW - 10_000,
  updatedAt: NOW - 10_000,
};

const WORKSPACE: WorkspaceRow = {
  id: WORKSPACE_ID,
  userId: USER_ID,
  projectId: null,
  hostId: HOST_ID,
  cwd: "C:\\isolated\\inbox-fixture",
  branch: "feat/inbox",
  kind: "worktree",
  parentWorkspaceId: null,
  createdAt: NOW - 10_000,
  updatedAt: NOW - 10_000,
};

const unusedNoiseEngine: GatewayNoiseEngine = {
  async startResponder(): Promise<GatewayNoiseHandshake> {
    throw new Error("not_used_in_inbox_test");
  },
};

function approvalRequest(overrides: Partial<PendingRequest> = {}): PendingRequest {
  return {
    id: APPROVAL_ID,
    hostId: HOST_ID,
    userId: USER_ID,
    method: "item/commandExecution/requestApproval",
    params: {
      threadId: CODEX_NATIVE,
      turnId: "turn-approval",
      itemId: "command-1",
      reason: "Review synthetic approval",
    },
    at: NOW - 100,
    ...overrides,
  };
}

function userInputRequest(overrides: {
  readonly id?: string;
  readonly at?: number;
  readonly autoResolutionMs?: number;
} = {}): PendingRequest {
  return {
    id: overrides.id ?? USER_INPUT_ID,
    hostId: HOST_ID,
    userId: USER_ID,
    method: "item/tool/requestUserInput",
    params: {
      threadId: CODEX_NATIVE,
      turnId: "turn-input",
      itemId: "input-1",
      isBlocking: true,
      ...(overrides.autoResolutionMs === undefined
        ? {}
        : { autoResolutionMs: overrides.autoResolutionMs }),
      questions: [
        {
          id: "scope",
          header: "Scope",
          question: "Choose a scope",
          isOther: false,
          isSecret: false,
          options: [
            { label: "Workspace", description: "Only this workspace" },
            { label: "Host", description: "This Host" },
          ],
        },
        {
          id: "note",
          header: "Note",
          question: "Add a private note",
          isOther: false,
          isSecret: true,
        },
      ],
    },
    at: overrides.at ?? NOW - 120,
  };
}

function mcpBooleanRequest(): PendingRequest {
  return {
    id: "req-mcp-boolean",
    hostId: HOST_ID,
    userId: USER_ID,
    method: "mcpServer/elicitation/request",
    params: {
      threadId: CODEX_NATIVE,
      turnId: "turn-mcp-boolean",
      serverName: "fixture-server",
      mode: "form",
      message: "Confirm the reversible test action",
      requestedSchema: {
        type: "object",
        properties: {
          confirm: { type: "boolean", title: "Confirm" },
        },
        required: ["confirm"],
      },
    },
    at: NOW - 90,
  };
}

function acpPermission(): AcpPendingPermission {
  return {
    requestId: ACP_REQUEST_ID,
    agentRequestId: 7,
    sessionId: `acp:${ACP_NATIVE}`,
    canonicalSessionId: ACP_CANONICAL,
    hostId: HOST_ID,
    title: "Approve synthetic ACP permission",
    toolCallId: "tool-1",
    options: [
      { optionId: "allow-1", name: "Allow once", kind: "allow_once", scope: "once" },
      {
        optionId: "allow-always-1",
        name: "Always allow",
        kind: "allow_always",
        scope: "persistent",
      },
      { optionId: "reject-1", name: "Reject once", kind: "reject_once", scope: "once" },
    ],
    at: NOW - 60,
  };
}

function storedGrant(
  capability: MobileCapability,
  resource: MobileResourceRef,
  constraints: MobileGrantConstraints = {},
): StoredMobileGrant {
  return {
    id: `${capability}:${resource.kind}:${resource.id}`,
    deviceId: DEVICE_ID,
    userId: USER_ID,
    capability,
    resource,
    constraints,
    grantRevision: 1,
    createdAt: NOW - 10_000,
    revokedAt: null,
  };
}

function defaultGrants(): StoredMobileGrant[] {
  return [
    storedGrant("approvals.read", { kind: "gateway", id: GATEWAY_ID }),
    storedGrant("approvals.decide", { kind: "conversation", id: CODEX_SESSION_ID }),
    storedGrant("user_input.respond", { kind: "conversation", id: CODEX_SESSION_ID }),
    storedGrant("approvals.decide", { kind: "conversation", id: ACP_SESSION_ID }),
  ];
}

class Harness {
  grants: StoredMobileGrant[];
  requests: PendingRequest[];
  acp: AcpPendingPermission[];
  connected: boolean;
  hostStatus: "online" | "offline" | "unknown" | "auth-required";
  dispatchOutcome: "accepted" | "stale" | "outcome_unknown";
  acpOutcome: "ok" | "stale" | "outcome_unknown";
  pendingReadError: boolean;
  acpReadError: boolean;
  discoveryError: boolean;
  discoveryWarnings: string[];
  discoverySessions: boolean;
  readonly codexDispatches: Array<{
    requestId: string;
    result: unknown;
    threadId: string | undefined;
  }> = [];
  readonly acpDispatches: Array<{
    requestId: string;
    optionId: string;
    canonicalSessionId: string | undefined;
  }> = [];
  readonly authority;
  readonly registry = new MobileProtocolRegistry();
  readonly database = new DatabaseSync(":memory:");
  readonly ledger: SqliteMobileOperationLedger;

  constructor(options: {
    readonly grants?: StoredMobileGrant[];
    readonly requests?: PendingRequest[];
    readonly acp?: AcpPendingPermission[];
    readonly connected?: boolean;
    readonly hostStatus?: "online" | "offline" | "unknown" | "auth-required";
    readonly dispatchOutcome?: "accepted" | "stale" | "outcome_unknown";
    readonly acpOutcome?: "ok" | "stale" | "outcome_unknown";
    readonly pendingReadError?: boolean;
    readonly acpReadError?: boolean;
    readonly discoveryError?: boolean;
    readonly discoveryWarnings?: string[];
    readonly discoverySessions?: boolean;
  } = {}) {
    this.grants = options.grants ?? defaultGrants();
    this.requests = [...(options.requests ?? [])];
    this.acp = [...(options.acp ?? [])];
    this.connected = options.connected ?? true;
    this.hostStatus = options.hostStatus ?? "online";
    this.dispatchOutcome = options.dispatchOutcome ?? "accepted";
    this.acpOutcome = options.acpOutcome ?? "ok";
    this.pendingReadError = options.pendingReadError ?? false;
    this.acpReadError = options.acpReadError ?? false;
    this.discoveryError = options.discoveryError ?? false;
    this.discoveryWarnings = options.discoveryWarnings ?? [];
    this.discoverySessions = options.discoverySessions ?? true;
    this.ledger = new SqliteMobileOperationLedger(this.database);
    this.authority = createGatewayMobileInboxAuthority({
      identityRepository: {
        listActiveGrants: () => this.grants,
      },
      gatewayId: GATEWAY_ID,
      now: () => NOW,
      listHosts: () => [HOST],
      listWorkspaces: () => [WORKSPACE],
      listProjects: () => [],
      discoverIndexedSessions: (async () => {
        if (this.discoveryError) throw new Error("discovery unavailable");
        return {
          sessions: this.discoverySessions
            ? [
                {
                  hostId: HOST_ID,
                  workspaceId: WORKSPACE_ID,
                  provider: "codex",
                  nativeId: CODEX_NATIVE,
                  title: "Inbox fixture",
                  status: "waiting",
                  updatedAt: NOW,
                },
                {
                  hostId: HOST_ID,
                  workspaceId: WORKSPACE_ID,
                  provider: "agy",
                  nativeId: ACP_NATIVE,
                  title: "ACP fixture",
                  status: "waiting",
                  updatedAt: NOW,
                },
              ]
            : [],
          warnings: [...this.discoveryWarnings],
        };
      }) as never,
      pendingRequestsSnapshotFor: () => {
        if (this.pendingReadError) throw new Error("pending source unavailable");
        return {
          requests: [...this.requests],
          connected: this.connected,
          hostStatus: this.hostStatus,
        };
      },
      pendingAcpPermissionsFor: () => {
        if (this.acpReadError) throw new Error("ACP source unavailable");
        return [...this.acp];
      },
      respondToRequest: (_userId, _hostId, requestId, result, threadId) => {
        this.codexDispatches.push({ requestId, result, threadId });
        if (this.dispatchOutcome === "stale") return "stale";
        this.requests = this.requests.filter((request) => request.id !== requestId);
        return this.dispatchOutcome;
      },
      respondAcpPermissionOption: async (_userId, _hostId, requestId, optionId, canonicalSessionId) => {
        this.acpDispatches.push({ requestId, optionId, canonicalSessionId });
        if (this.acpOutcome !== "ok") return this.acpOutcome;
        this.acp = this.acp.filter((permission) => permission.requestId !== requestId);
        return "ok";
      },
      assertStructuredApprovalOwner: () => undefined,
    });
    registerMobileInboxProtocol(this.registry, this.authority);
  }

  auth(grants: readonly string[] = [
    "approvals.read",
    "approvals.decide",
    "user_input.respond",
  ]): MobileAuthContext {
    return {
      userId: USER_ID,
      deviceId: DEVICE_ID,
      grantRevision: "1",
      grants,
    };
  }

  client(grants?: readonly string[]): ProtocolClient {
    return new ProtocolClient(this, this.auth(grants));
  }

  close(): void {
    this.database.close();
  }
}

class ProtocolClient {
  readonly delivered: ProtocolMessage[] = [];
  readonly connection: MobileProtocolConnection;
  private sequence = 300;

  constructor(
    private readonly harness: Harness,
    readonly auth: MobileAuthContext,
  ) {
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
    assert.ok(this.delivered.some((message) => message.type === "welcome"));
  }

  async request(
    method: string,
    params: Record<string, unknown> = {},
    operationId?: string,
  ): Promise<Response> {
    const requestId = this.uuid();
    await this.connection.receive({
      v: 1,
      type: "request",
      requestId,
      method,
      params,
      ...(operationId === undefined ? {} : { operationId }),
    });
    const response = [...this.delivered]
      .reverse()
      .find(
        (message): message is Response =>
          message.type === "response" && message.replyTo === requestId,
      );
    assert.ok(response, `missing response for ${method}`);
    assert.equal(validateResponse(response).ok, true);
    return response;
  }

  async close(): Promise<void> {
    await this.connection.close("test_complete");
  }
}

function successResult<T>(response: Response): T {
  assert.equal(response.ok, true, JSON.stringify(response));
  return (response as Extract<Response, { readonly ok: true }>).result as unknown as T;
}

function errorCode(response: Response): string {
  assert.equal(response.ok, false);
  return (response as Extract<Response, { readonly ok: false }>).error.code;
}

test("inbox snapshot projects real pending requests with resource-scoped grants and redacted text", async () => {
  const pathProbe = "C:\\isolated\\sensitive-fixture-file.txt";
  const urlProbe = "https://fixture.invalid/private-request";
  const tokenProbe = "fixture-probe-value";
  const harness = new Harness({
    requests: [
      approvalRequest({
        params: {
          threadId: CODEX_NATIVE,
          turnId: "turn-approval",
          itemId: "command-1",
          reason: `Read ${pathProbe} and fetch ${urlProbe}?token=${tokenProbe}`,
        },
      }),
      userInputRequest(),
    ],
    acp: [acpPermission()],
  });
  try {
    const snapshot = await harness.authority.readSnapshot(
      harness.auth(),
      AbortSignal.timeout(2_000),
    );
    assert.equal(snapshot.authoritative, true);
    assert.equal(snapshot.items.length, 3);
    const approval = snapshot.items.find(
      (item) => item.kind === "approval" && item.sessionId === CODEX_SESSION_ID,
    );
    const acp = snapshot.items.find(
      (item) => item.kind === "approval" && item.sessionId === ACP_SESSION_ID,
    );
    const input = snapshot.items.find((item) => item.kind === "user-input");
    assert.ok(approval);
    assert.ok(acp);
    assert.ok(input);
    assert.deepEqual(approval.allowedActions, ["approve", "deny"]);
    assert.deepEqual(acp.allowedActions, ["select"]);
    assert.deepEqual(acp.permissionOptions?.map((option) => [option.id, option.scope]), [
      ["allow-1", "once"],
      ["allow-always-1", "persistent"],
      ["reject-1", "once"],
    ]);
    assert.deepEqual(input.allowedActions, ["respond"]);
    assert.deepEqual(input.form.map((field) => [field.id, field.type]), [
      ["scope", "select"],
      ["note", "text"],
    ]);
    const note = input.form[1];
    assert.equal(
      note && (note.type === "text" || note.type === "textarea") ? note.secret : false,
      true,
    );
    const serialized = JSON.stringify(snapshot);
    assert.equal(serialized.includes(pathProbe), false);
    assert.equal(serialized.includes(urlProbe), false);
    assert.equal(serialized.includes(tokenProbe), false);
    assert.match(serialized, /redacted-path|redacted-url|redacted-secret/);

    const scoped = new Harness({
      grants: [
        storedGrant("approvals.read", { kind: "gateway", id: GATEWAY_ID }),
        storedGrant("approvals.decide", { kind: "conversation", id: ACP_SESSION_ID }),
      ],
      requests: [approvalRequest()],
      acp: [acpPermission()],
    });
    try {
      const scopedSnapshot = await scoped.authority.readSnapshot(
        scoped.auth(["approvals.read", "approvals.decide"]),
        AbortSignal.timeout(2_000),
      );
      const readOnlyApproval = scopedSnapshot.items.find(
        (item) => item.kind === "approval" && item.sessionId === CODEX_SESSION_ID,
      );
      const writableAcp = scopedSnapshot.items.find(
        (item) => item.kind === "approval" && item.sessionId === ACP_SESSION_ID,
      );
      assert.deepEqual(readOnlyApproval?.allowedActions, []);
      assert.deepEqual(writableAcp?.allowedActions, ["select"]);
      await assert.rejects(
        () =>
          scoped.authority.decide(
            {
              itemId: readOnlyApproval!.id,
              expectedRevision: readOnlyApproval!.revision,
              decision: "approve",
            },
            scoped.auth(["approvals.read", "approvals.decide"]),
            AbortSignal.timeout(2_000),
          ),
        (error: unknown) =>
          error instanceof MobileInboxAuthorityError && error.code === "forbidden",
      );
      assert.equal(scoped.codexDispatches.length, 0);
    } finally {
      scoped.close();
    }
  } finally {
    harness.close();
  }
});

test("inbox changes return operation-ledger receipts and duplicate IDs never dispatch twice", async () => {
  const harness = new Harness({
    requests: [approvalRequest(), userInputRequest()],
  });
  const client = harness.client();
  try {
    await client.hello();
    const snapshot = successResult<{
      items: Array<{
        id: string;
        revision: number;
        kind: string;
        form: Array<{ id: string; options?: Array<{ id: string }> }>;
      }>;
    }>(await client.request("inbox.snapshot"));
    const approval = snapshot.items.find((item) => item.kind === "approval")!;
    const input = snapshot.items.find((item) => item.kind === "user-input")!;
    const decideParams = {
      itemId: approval.id,
      expectedRevision: approval.revision,
      decision: "approve",
    };
    const first = successResult<{
      operationId: string;
      state: string;
      resultRef?: { kind: string; id: string };
      safeToResendSameOperationId: boolean;
    }>(await client.request("inbox.decide", decideParams, OP_DECIDE));
    assert.equal(first.operationId, OP_DECIDE);
    assert.equal(first.state, "completed");
    assert.deepEqual(first.resultRef, { kind: "inbox-item", id: approval.id });
    assert.equal(first.safeToResendSameOperationId, false);
    assert.equal(harness.codexDispatches.length, 1);
    assert.deepEqual(harness.codexDispatches[0], {
      requestId: APPROVAL_ID,
      result: { decision: "accept" },
      threadId: CODEX_NATIVE,
    });

    const replay = successResult<{
      operationId: string;
      state: string;
      fingerprintMatched: boolean;
    }>(await client.request("inbox.decide", decideParams, OP_DECIDE));
    assert.equal(replay.operationId, OP_DECIDE);
    assert.equal(replay.state, "completed");
    assert.equal(replay.fingerprintMatched, true);
    assert.equal(harness.codexDispatches.length, 1);

    const reused = await client.request(
      "inbox.decide",
      { ...decideParams, decision: "deny" },
      OP_DECIDE,
    );
    assert.equal(errorCode(reused), "operation_id_reused");
    assert.equal(harness.codexDispatches.length, 1);

    const stale = successResult<{ state: string }>(
      await client.request("inbox.decide", decideParams, OP_DECIDE_OTHER),
    );
    assert.equal(stale.state, "rejected");
    assert.equal(harness.codexDispatches.length, 1);

    const invalidParams = {
      itemId: input.id,
      expectedRevision: input.revision,
      values: { scope: "option-2" },
    };
    const invalid = successResult<{ state: string }>(
      await client.request("inbox.respond", invalidParams, OP_RESPOND_INVALID),
    );
    assert.equal(invalid.state, "rejected");
    const blankRequired = successResult<{ state: string }>(
      await client.request(
        "inbox.respond",
        {
          ...invalidParams,
          values: { scope: "option-2", note: "   " },
        },
        OP_RESPOND_BLANK,
      ),
    );
    assert.equal(blankRequired.state, "rejected");
    assert.equal(harness.codexDispatches.length, 1);

    const privateProbe = "fixture-private-answer";
    const respondParams = {
      itemId: input.id,
      expectedRevision: input.revision,
      values: { scope: "option-2", note: privateProbe },
    };
    const responded = await client.request("inbox.respond", respondParams, OP_RESPOND);
    const respondedResult = successResult<{ state: string; resultRef: { kind: string; id: string } }>(
      responded,
    );
    assert.equal(respondedResult.state, "completed");
    assert.deepEqual(respondedResult.resultRef, { kind: "inbox-item", id: input.id });
    assert.equal(harness.codexDispatches.length, 2);
    assert.deepEqual(harness.codexDispatches[1]?.result, {
      answers: {
        scope: { answers: ["Host"] },
        note: { answers: [privateProbe] },
      },
    });
    assert.equal(JSON.stringify(responded).includes(privateProbe), false);

    const inputReplay = successResult<{ state: string }>(
      await client.request("inbox.respond", respondParams, OP_RESPOND),
    );
    assert.equal(inputReplay.state, "completed");
    assert.equal(harness.codexDispatches.length, 2);
  } finally {
    await client.close();
    harness.close();
  }
});

test("ACP permission decisions use the real responder and remain idempotent", async () => {
  const harness = new Harness({ acp: [acpPermission()] });
  const client = harness.client();
  try {
    await client.hello();
    const snapshot = successResult<{ items: Array<{ id: string; revision: number }> }>(
      await client.request("inbox.snapshot"),
    );
    const item = snapshot.items[0]!;
    const params = {
      itemId: item.id,
      expectedRevision: item.revision,
      decision: "select",
      optionId: "reject-1",
    };
    const generic = successResult<{ state: string }>(
      await client.request(
        "inbox.decide",
        {
          itemId: item.id,
          expectedRevision: item.revision,
          decision: "approve",
        },
        OP_DECIDE_GENERIC,
      ),
    );
    assert.equal(generic.state, "rejected");
    assert.equal(harness.acpDispatches.length, 0);
    const first = successResult<{ state: string }>(
      await client.request("inbox.decide", params, OP_DECIDE),
    );
    assert.equal(first.state, "completed");
    assert.deepEqual(harness.acpDispatches, [
      {
        requestId: ACP_REQUEST_ID,
        optionId: "reject-1",
        canonicalSessionId: ACP_CANONICAL,
      },
    ]);
    const replay = successResult<{ state: string }>(
      await client.request("inbox.decide", params, OP_DECIDE),
    );
    assert.equal(replay.state, "completed");
    assert.equal(harness.acpDispatches.length, 1);
  } finally {
    await client.close();
    harness.close();
  }
});

test("required MCP boolean inputs accept an explicit false answer", async () => {
  const harness = new Harness({ requests: [mcpBooleanRequest()] });
  const client = harness.client();
  try {
    await client.hello();
    const snapshot = successResult<{
      items: Array<{
        id: string;
        revision: number;
        form: Array<{ id: string; type: string; required: boolean }>;
      }>;
    }>(await client.request("inbox.snapshot"));
    const item = snapshot.items[0]!;
    assert.deepEqual(item.form, [
      { id: "confirm", label: "Confirm", type: "boolean", required: true },
    ]);
    const result = successResult<{ state: string }>(
      await client.request(
        "inbox.respond",
        {
          itemId: item.id,
          expectedRevision: item.revision,
          values: { confirm: false },
        },
        OP_RESPOND,
      ),
    );
    assert.equal(result.state, "completed");
    assert.deepEqual(harness.codexDispatches[0]?.result, {
      action: "accept",
      content: { confirm: false },
      _meta: null,
    });
  } finally {
    await client.close();
    harness.close();
  }
});

test("ACP persistent option scope is surfaced and a dead delivery remains outcome_unknown", async () => {
  const permission = acpPermission();
  permission.options = [
    {
      optionId: "allow-always",
      name: "Always allow",
      kind: "allow_always",
      scope: "persistent",
    },
  ];
  const harness = new Harness({
    acp: [permission],
    acpOutcome: "outcome_unknown",
  });
  const client = harness.client();
  try {
    await client.hello();
    const snapshot = successResult<{
      items: Array<{
        id: string;
        revision: number;
        allowedActions: string[];
        permissionOptions?: Array<{ id: string; kind: string; scope: string }>;
      }>;
    }>(await client.request("inbox.snapshot"));
    const item = snapshot.items[0]!;
    assert.deepEqual(item.allowedActions, ["select"]);
    assert.deepEqual(item.permissionOptions, [
      {
        id: "allow-always",
        name: "Always allow",
        kind: "allow_always",
        scope: "persistent",
      },
    ]);
    const generic = successResult<{ state: string }>(
      await client.request(
        "inbox.decide",
        {
          itemId: item.id,
          expectedRevision: item.revision,
          decision: "approve",
        },
        OP_DECIDE_GENERIC,
      ),
    );
    assert.equal(generic.state, "rejected");
    assert.equal(harness.acpDispatches.length, 0);

    const unknown = successResult<{
      state: string;
      error?: { safeToRetrySameOperation: boolean };
    }>(
      await client.request(
        "inbox.decide",
        {
          itemId: item.id,
          expectedRevision: item.revision,
          decision: "select",
          optionId: "allow-always",
        },
        OP_DECIDE,
      ),
    );
    assert.equal(unknown.state, "outcome_unknown");
    assert.equal(unknown.error?.safeToRetrySameOperation, false);
    assert.deepEqual(harness.acpDispatches, [
      {
        requestId: ACP_REQUEST_ID,
        optionId: "allow-always",
        canonicalSessionId: ACP_CANONICAL,
      },
    ]);
    assert.equal(harness.acp.length, 1);
  } finally {
    await client.close();
    harness.close();
  }
});

test("expired, stale, and offline items stay read-only and never dispatch", async () => {
  const expiredHarness = new Harness({
    requests: [
      userInputRequest({
        at: NOW - 1_000,
        autoResolutionMs: 500,
      }),
    ],
  });
  const expiredClient = expiredHarness.client();
  try {
    await expiredClient.hello();
    const snapshot = successResult<{
      items: Array<{ id: string; revision: number; status: string; allowedActions: string[] }>;
    }>(await expiredClient.request("inbox.snapshot"));
    assert.equal(snapshot.items[0]?.status, "expired");
    assert.deepEqual(snapshot.items[0]?.allowedActions, []);
    const result = successResult<{ state: string }>(
      await expiredClient.request(
        "inbox.respond",
        {
          itemId: snapshot.items[0]!.id,
          expectedRevision: snapshot.items[0]!.revision,
          values: { scope: "option-1", note: "synthetic" },
        },
        OP_RESPOND,
      ),
    );
    assert.equal(result.state, "rejected");
    assert.equal(expiredHarness.codexDispatches.length, 0);
  } finally {
    await expiredClient.close();
    expiredHarness.close();
  }

  const staleHarness = new Harness({ requests: [approvalRequest()] });
  const staleClient = staleHarness.client();
  try {
    await staleClient.hello();
    const snapshot = successResult<{ items: Array<{ id: string; revision: number }> }>(
      await staleClient.request("inbox.snapshot"),
    );
    staleHarness.requests = [];
    const stale = successResult<{ state: string }>(
      await staleClient.request(
        "inbox.decide",
        {
          itemId: snapshot.items[0]!.id,
          expectedRevision: snapshot.items[0]!.revision,
          decision: "approve",
        },
        OP_DECIDE,
      ),
    );
    assert.equal(stale.state, "rejected");
    assert.equal(staleHarness.codexDispatches.length, 0);
  } finally {
    await staleClient.close();
    staleHarness.close();
  }

  const offlineHarness = new Harness({
    connected: false,
    hostStatus: "offline",
    requests: [approvalRequest()],
  });
  const offlineClient = offlineHarness.client();
  try {
    await offlineClient.hello();
    const snapshot = successResult<{
      authoritative: boolean;
      items: Array<{ id: string; revision: number; allowedActions: string[] }>;
    }>(await offlineClient.request("inbox.snapshot"));
    assert.equal(snapshot.authoritative, false);
    assert.deepEqual(snapshot.items[0]?.allowedActions, []);
    const result = successResult<{ state: string }>(
      await offlineClient.request(
        "inbox.decide",
        {
          itemId: snapshot.items[0]!.id,
          expectedRevision: snapshot.items[0]!.revision,
          decision: "approve",
        },
        OP_DECIDE,
      ),
    );
    assert.equal(result.state, "rejected");
    assert.equal(offlineHarness.codexDispatches.length, 0);
  } finally {
    await offlineClient.close();
    offlineHarness.close();
  }
});

test("unavailable or incomplete inbox sources never report an authoritative snapshot", async () => {
  const cases: Array<{
    readonly label: string;
    readonly options: ConstructorParameters<typeof Harness>[0];
    readonly grants?: StoredMobileGrant[];
  }> = [
    {
      label: "pending request source",
      options: { requests: [approvalRequest()], pendingReadError: true },
    },
    {
      label: "ACP source",
      options: { requests: [approvalRequest()], acpReadError: true },
    },
    {
      label: "discovery failure",
      options: { requests: [approvalRequest()], discoveryError: true },
    },
    {
      label: "discovery warnings",
      options: {
        requests: [approvalRequest()],
        discoveryWarnings: ["provider discovery incomplete"],
      },
    },
    {
      label: "unmapped candidate",
      options: { requests: [approvalRequest()], discoverySessions: false },
    },
    {
      label: "conversation-only grant with unmapped candidate",
      options: { requests: [approvalRequest()], discoverySessions: false },
      grants: [
        storedGrant("approvals.read", {
          kind: "conversation",
          id: CODEX_SESSION_ID,
        }),
      ],
    },
  ];
  for (const entry of cases) {
    const harness = new Harness(entry.options);
    if (entry.grants) harness.grants = entry.grants;
    try {
      const snapshot = await harness.authority.readSnapshot(
        harness.auth(),
        AbortSignal.timeout(2_000),
      );
      assert.equal(snapshot.authoritative, false, entry.label);
      if (entry.label === "unmapped candidate") {
        assert.equal(snapshot.items.length, 1);
        assert.equal(snapshot.items[0]?.sessionId, null);
        assert.deepEqual(snapshot.items[0]?.allowedActions, []);
      }
      if (entry.label === "conversation-only grant with unmapped candidate") {
        assert.equal(snapshot.items.length, 0);
      }
    } finally {
      harness.close();
    }
  }
});

test("unknown write outcomes remain frozen in the durable ledger across reconnect", async () => {
  const harness = new Harness({
    requests: [approvalRequest()],
    dispatchOutcome: "outcome_unknown",
  });
  const first = harness.client();
  let originalItem: { id: string; revision: number } | null = null;
  let originalParams: Record<string, unknown> | null = null;
  try {
    await first.hello();
    const snapshot = successResult<{ items: Array<{ id: string; revision: number }> }>(
      await first.request("inbox.snapshot"),
    );
    const item = snapshot.items[0]!;
    originalItem = item;
    const params = {
      itemId: item.id,
      expectedRevision: item.revision,
      decision: "approve",
    };
    originalParams = params;
    const unknown = successResult<{
      state: string;
      safeToResendSameOperationId: boolean;
      error?: { code: string; safeToRetrySameOperation: boolean };
    }>(await first.request("inbox.decide", params, OP_UNKNOWN));
    assert.equal(unknown.state, "outcome_unknown");
    assert.equal(unknown.safeToResendSameOperationId, false);
    assert.equal(unknown.error?.code, "operation_outcome_unknown");
    assert.equal(unknown.error?.safeToRetrySameOperation, false);
    assert.equal(harness.codexDispatches.length, 1);
  } finally {
    await first.close();
  }

  const second = harness.client();
  try {
    await second.hello();
    const snapshot = successResult<{ items: unknown[] }>(
      await second.request("inbox.snapshot"),
    );
    assert.equal(snapshot.items.length, 0);
    const status = successResult<{ state: string; safeToResendSameOperationId: boolean }>(
      await second.request("operations.status", { operationId: OP_UNKNOWN }),
    );
    assert.equal(status.state, "outcome_unknown");
    assert.equal(status.safeToResendSameOperationId, false);
    assert.ok(originalItem);
    assert.ok(originalParams);
    const replay = successResult<{
      state: string;
      fingerprintMatched: boolean;
    }>(
      await second.request("inbox.decide", originalParams, OP_UNKNOWN),
    );
    assert.equal(replay.state, "outcome_unknown");
    assert.equal(replay.fingerprintMatched, true);
    assert.equal(harness.codexDispatches.length, 1);
    const mismatched = await second.request(
      "inbox.decide",
      {
        itemId: originalItem.id,
        expectedRevision: originalItem.revision,
        decision: "deny",
      },
      OP_UNKNOWN,
    );
    assert.equal(errorCode(mismatched), "operation_id_reused");
    assert.equal(harness.codexDispatches.length, 1);
  } finally {
    await second.close();
    harness.close();
  }
});

test("Gateway runtime advertises core.inbox only when real authority is wired", async () => {
  const emptyAuthority = {
    async readSnapshot() {
      return { items: [], authoritative: true };
    },
    async decide() {
      return { kind: "accepted" as const, itemId: "unused" };
    },
    async respond() {
      return { kind: "accepted" as const, itemId: "unused" };
    },
  };
  const auth: MobileAuthContext = {
    userId: USER_ID,
    deviceId: DEVICE_ID,
    grantRevision: "1",
    grants: ["approvals.read", "approvals.decide", "user_input.respond"],
  };

  const withoutDatabase = new DatabaseSync(":memory:");
  const without = createMobileGatewayRuntime({
    database: withoutDatabase,
    masterSecret: Buffer.alloc(32, 0x21),
    gatewayVersion: "0.1.73-test",
    enabled: false,
    noiseEngine: unusedNoiseEngine,
  });
  try {
    const resolved = without.registry.resolve(auth);
    assert.equal(
      resolved.capabilities.some((capability) => capability.id === "core.inbox"),
      false,
    );
  } finally {
    await without.close();
    withoutDatabase.close();
  }

  const withDatabase = new DatabaseSync(":memory:");
  const withAuthority = createMobileGatewayRuntime({
    database: withDatabase,
    masterSecret: Buffer.alloc(32, 0x22),
    gatewayVersion: "0.1.73-test",
    enabled: false,
    noiseEngine: unusedNoiseEngine,
    inboxAuthority: emptyAuthority,
  });
  try {
    const resolved = withAuthority.registry.resolve(auth);
    const capability = resolved.capabilities.find((entry) => entry.id === "core.inbox");
    assert.equal(capability?.support, "supported");
    assert.deepEqual(
      capability?.methods.map((method) => [method.name, method.safety]),
      [
        ["inbox.decide", "operation"],
        ["inbox.respond", "operation"],
        ["inbox.snapshot", "read"],
      ],
    );
  } finally {
    await withAuthority.close();
    withDatabase.close();
  }

  const productionDatabase = new DatabaseSync(":memory:");
  const production = createProductionMobileGatewayRuntime({
    database: productionDatabase,
    masterSecret: Buffer.alloc(32, 0x23),
    gatewayVersion: "0.1.73-test",
    enabled: false,
    noiseEngine: unusedNoiseEngine,
  });
  try {
    const resolved = production.registry.resolve(auth);
    assert.equal(
      resolved.capabilities.some((capability) => capability.id === "core.inbox"),
      true,
    );
  } finally {
    await production.close();
    productionDatabase.close();
  }
});

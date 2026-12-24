import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  validateResponse,
  validateWelcome,
  type ErrorResponse,
  type ProtocolMessage,
  type Response,
  type SuccessResponse,
  type Welcome,
} from "@sovrel/mobile-contracts";
import {
  InMemoryOperationLedger,
  MOBILE_TEMPLATES_CAPABILITY,
  MOBILE_TEMPLATES_LIST_METHOD,
  MOBILE_TEMPLATES_READ_GRANT,
  MobileProtocolError,
  MobileProtocolRegistry,
  createMobileProtocolConnection,
  registerMobileTemplatesProtocol,
  type MobileAuthContext,
  type MobileProtocolConnection,
} from "../src/mobile/protocol/index.js";
import {
  GatewayMobileTemplatesReadModel,
  MOBILE_TEMPLATES_MAX_CONTROL_BYTES,
  type MobileTemplatesReadModel,
} from "../src/mobile/templates/index.js";
import type { PluginManifestSummary } from "../src/plugins/types.js";

const NOW = 1_800_000_000_000;
const GATEWAY_ID = "gw:v1:templates-test";

function templatesAuth(
  overrides: Partial<MobileAuthContext> = {},
): MobileAuthContext {
  return {
    userId: "user-tpl-1",
    deviceId: "dev-tpl-1",
    gatewayId: GATEWAY_ID,
    grantRevision: "rev-1",
    grants: [MOBILE_TEMPLATES_READ_GRANT],
    grantScopes: [
      {
        capability: MOBILE_TEMPLATES_READ_GRANT,
        resource: { kind: "gateway", id: GATEWAY_ID },
        constraints: { readOnly: true },
      },
    ],
    ...overrides,
  };
}

function samplePlugin(): PluginManifestSummary {
  return {
    schemaVersion: "sovrel-plugin-v2",
    id: "review-kit",
    namespace: "review-kit",
    version: "1.0.0",
    displayName: "Review Kit",
    description: "Read-only prompt templates",
    entrySlot: "extensions",
    capabilities: ["prompt-templates"],
    panelSummary: null,
    externalUrl: null,
    externalLabel: null,
    quickAction: null,
    quickActionLabel: null,
    promptTemplates: [
      {
        id: "security-check",
        title: "Security check",
        description: "Check boundaries",
        category: "Security",
        prompt: "Audit the diff for auth and path bugs.",
        targetProvider: "codex",
      },
    ],
    workflowPresets: [],
    statusWidgets: [],
    links: [],
    requires: null,
    permissions: [],
    projectPages: [],
    taskFields: [],
    artifactTypes: [],
    projectQuickActions: [],
    dirName: "review-kit",
  };
}

function harness(options: {
  readonly auth?: MobileAuthContext;
  readonly model?: MobileTemplatesReadModel;
} = {}) {
  const auth = options.auth ?? templatesAuth();
  const model =
    options.model ??
    new GatewayMobileTemplatesReadModel({
      now: () => NOW,
      discoverPlugins: () => ({
        schemaVersion: "sovrel-plugin-v3",
        supportedSchemas: ["sovrel-plugin-v1", "sovrel-plugin-v2", "sovrel-plugin-v3"],
        plugins: [samplePlugin()],
        diagnostics: [],
        catalog: [],
        scannedAt: NOW,
      }),
      readEnablement: () => ({ preferences: {} }),
    });
  const registry = new MobileProtocolRegistry();
  registerMobileTemplatesProtocol(registry, model);
  const delivered: ProtocolMessage[] = [];
  let seq = 1;
  const connection = createMobileProtocolConnection({
    enabled: true,
    send: (message) => {
      delivered.push(message);
    },
    auth,
    gatewayId: GATEWAY_ID,
    gatewayVersion: "0.1.73",
    registry,
    operationLedger: new InMemoryOperationLedger({ now: () => NOW }),
    now: () => NOW,
    randomUUID: () => `00000000-0000-4000-8000-${(seq++).toString(16).padStart(12, "0")}`,
  });
  return { connection, delivered, auth, registry, model };
}

async function hello(
  connection: MobileProtocolConnection,
  delivered: readonly ProtocolMessage[],
): Promise<Welcome> {
  await connection.receive({
    v: 1,
    type: "hello",
    clientRequestId: "00000000-0000-4000-8000-000000000001",
    protocolVersions: [1],
    client: { platform: "android", appVersion: "1.0.0" },
  });
  const welcome = delivered.find((m): m is Welcome => m.type === "welcome");
  assert.ok(welcome);
  assert.equal(validateWelcome(welcome).ok, true);
  return welcome;
}

async function requestTemplates(
  connection: MobileProtocolConnection,
  delivered: ProtocolMessage[],
  params: Record<string, unknown> = {},
): Promise<Response> {
  const requestId = randomUUID();
  await connection.receive({
    v: 1,
    type: "request",
    requestId,
    method: MOBILE_TEMPLATES_LIST_METHOD,
    params,
  });
  const response = [...delivered]
    .reverse()
    .find(
      (message): message is Response =>
        message.type === "response" && message.replyTo === requestId,
    );
  assert.ok(response);
  assert.equal(validateResponse(response).ok, true);
  return response;
}

test("registers core.templates rev 1 and serves templates.list with empty params", async () => {
  const stack = harness();
  await hello(stack.connection, stack.delivered);
  const capability = stack.registry
    .resolve(stack.auth)
    .capabilities.find((entry) => entry.id === MOBILE_TEMPLATES_CAPABILITY);
  assert.equal(capability?.support, "supported");
  assert.equal(capability?.revision, 1);
  assert.deepEqual(capability?.methods, [
    { name: MOBILE_TEMPLATES_LIST_METHOD, revision: 1, safety: "read" },
  ]);

  const response = await requestTemplates(stack.connection, stack.delivered, {});
  assert.equal(response.ok, true);
  const result = (response as SuccessResponse).result as {
    templates: Array<Record<string, unknown>>;
    truncated: boolean;
  };
  assert.deepEqual(Object.keys(result).sort(), ["templates", "truncated"]);
  assert.equal(result.truncated, false);
  assert.equal(result.templates.length, 1);
  assert.equal(result.templates[0]?.title, "Security check");
});

test("rejects non-empty params and fails closed without active gateway-scoped grant", async () => {
  const granted = harness();
  await hello(granted.connection, granted.delivered);
  const badParams = await requestTemplates(granted.connection, granted.delivered, {
    extra: "nope",
  });
  assert.equal(badParams.ok, false);
  assert.equal((badParams as ErrorResponse).error.code, "invalid_params");
  assert.equal(
    (badParams as ErrorResponse).error.messageKey,
    "mobile.error.templates_invalid_params",
  );

  const noGrant = harness({ auth: templatesAuth({ grants: [], grantScopes: [] }) });
  await hello(noGrant.connection, noGrant.delivered);
  const ungrantedCap = noGrant.registry
    .resolve(noGrant.auth)
    .capabilities.find((entry) => entry.id === MOBILE_TEMPLATES_CAPABILITY);
  assert.deepEqual(ungrantedCap?.methods, []);
  const deniedMethod = await requestTemplates(noGrant.connection, noGrant.delivered);
  assert.equal(deniedMethod.ok, false);

  for (const auth of [
    templatesAuth({ grantScopes: [] }),
    templatesAuth({
      grantScopes: [
        {
          capability: MOBILE_TEMPLATES_READ_GRANT,
          resource: { kind: "gateway", id: "gw:v1:other" },
          constraints: { readOnly: true },
        },
      ],
    }),
    templatesAuth({
      grantScopes: [
        {
          capability: MOBILE_TEMPLATES_READ_GRANT,
          resource: { kind: "gateway", id: GATEWAY_ID },
          constraints: { readOnly: true, expiresAt: NOW },
        },
      ],
    }),
    templatesAuth({ gatewayId: "" }),
  ]) {
    const stack = harness({ auth });
    await hello(stack.connection, stack.delivered);
    const res = await requestTemplates(stack.connection, stack.delivered);
    assert.equal(res.ok, false);
    assert.equal((res as ErrorResponse).error.code, "forbidden");
    assert.equal(
      (res as ErrorResponse).error.messageKey,
      "mobile.error.templates_permission_denied",
    );
  }

  const model = new GatewayMobileTemplatesReadModel({ now: () => NOW });
  await assert.rejects(
    () => model.listTemplates(templatesAuth({ userId: "" })),
    (error: unknown) => error instanceof MobileProtocolError && error.code === "unauthenticated",
  );
});

test("masks internal errors, enforces adapter 64 KiB cap, preserves revocation, and handles abort", async () => {
  const failing = harness({
    model: new GatewayMobileTemplatesReadModel({
      now: () => NOW,
      discoverPlugins: () => {
        throw new Error("ENOENT C:\\Users\\secret\\plugins");
      },
    }),
  });
  await hello(failing.connection, failing.delivered);
  const failed = await requestTemplates(failing.connection, failing.delivered);
  assert.equal(failed.ok, false);
  assert.equal((failed as ErrorResponse).error.code, "internal_error");
  assert.equal(
    (failed as ErrorResponse).error.messageKey,
    "mobile.error.templates_unavailable",
  );
  assert.equal(JSON.stringify(failed).includes("secret"), false);
  assert.equal(JSON.stringify(failed).includes("ENOENT"), false);

  const oversized = harness({
    model: {
      async listTemplates() {
        return {
          truncated: false,
          templates: [
            {
              id: "tpl-0123456789abcdef",
              title: "Huge",
              description: null,
              category: null,
              prompt: "x".repeat(MOBILE_TEMPLATES_MAX_CONTROL_BYTES),
              targetProvider: "any",
            },
          ],
        };
      },
    },
  });
  await hello(oversized.connection, oversized.delivered);
  const capped = await requestTemplates(oversized.connection, oversized.delivered);
  assert.equal(capped.ok, false);
  assert.equal((capped as ErrorResponse).error.code, "internal_error");
  assert.equal(
    (capped as ErrorResponse).error.messageKey,
    "mobile.error.templates_unavailable",
  );

  const revoked = harness({
    model: {
      async listTemplates() {
        throw new MobileProtocolError({
          code: "authorization_revoked",
          safeToRetrySameOperation: false,
        });
      },
    },
  });
  await hello(revoked.connection, revoked.delivered);
  const revokedRes = await requestTemplates(revoked.connection, revoked.delivered);
  assert.equal(revokedRes.ok, false);
  assert.equal((revokedRes as ErrorResponse).error.code, "authorization_revoked");

  const abortController = new AbortController();
  const abortModel = new GatewayMobileTemplatesReadModel({
    now: () => NOW,
    discoverPlugins: async () => {
      abortController.abort();
      return {
        schemaVersion: "sovrel-plugin-v3",
        supportedSchemas: ["sovrel-plugin-v1", "sovrel-plugin-v2", "sovrel-plugin-v3"],
        plugins: [samplePlugin()],
        diagnostics: [],
        catalog: [],
        scannedAt: NOW,
      };
    },
  });
  await assert.rejects(
    () => abortModel.listTemplates(templatesAuth(), abortController.signal),
    (error: unknown) =>
      error instanceof MobileProtocolError && error.code === "deadline_exceeded",
  );

  const revokedAbort = new AbortController();
  const revokedAbortModel = new GatewayMobileTemplatesReadModel({
    now: () => NOW,
    discoverPlugins: async () => {
      revokedAbort.abort(
        new MobileProtocolError({
          code: "authorization_revoked",
          safeToRetrySameOperation: false,
        }),
      );
      throw new Error("interrupted internal failure");
    },
  });
  await assert.rejects(
    () => revokedAbortModel.listTemplates(templatesAuth(), revokedAbort.signal),
    (error: unknown) =>
      error instanceof MobileProtocolError && error.code === "authorization_revoked",
  );

  const paddedGatewayStack = harness({
    auth: templatesAuth({ gatewayId: ` ${GATEWAY_ID} ` }),
  });
  await hello(paddedGatewayStack.connection, paddedGatewayStack.delivered);
  const paddedRes = await requestTemplates(
    paddedGatewayStack.connection,
    paddedGatewayStack.delivered,
  );
  assert.equal(paddedRes.ok, false);
  assert.equal((paddedRes as ErrorResponse).error.code, "forbidden");

  const loneSurrogatePlugin = samplePlugin();
  loneSurrogatePlugin.promptTemplates.unshift({
    id: "bad-surrogate",
    title: "Hi \ud800 there",
    description: null,
    category: null,
    prompt: "Broken template should be skipped.",
    targetProvider: "any",
  });
  const surrogateStack = harness({
    model: new GatewayMobileTemplatesReadModel({
      now: () => NOW,
      discoverPlugins: () => ({
        schemaVersion: "sovrel-plugin-v3",
        supportedSchemas: ["sovrel-plugin-v1", "sovrel-plugin-v2", "sovrel-plugin-v3"],
        plugins: [loneSurrogatePlugin],
        diagnostics: [],
        catalog: [],
        scannedAt: NOW,
      }),
      readEnablement: () => ({ preferences: {} }),
    }),
  });
  await hello(surrogateStack.connection, surrogateStack.delivered);
  const surrogateRes = await requestTemplates(
    surrogateStack.connection,
    surrogateStack.delivered,
  );
  assert.equal(surrogateRes.ok, true);
  const surrogateResult = (surrogateRes as SuccessResponse).result as {
    templates: Array<{ title: string }>;
    truncated: boolean;
  };
  assert.deepEqual(
    surrogateResult.templates.map((entry) => entry.title),
    ["Security check"],
  );
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  validateResponse,
  type ErrorResponse,
  type ProtocolMessage,
  type Response,
  type SuccessResponse,
} from "@sovrel/mobile-contracts";
import type { HostRow } from "../src/db.js";
import {
  GatewayMobileDiagnosticsReadModel,
  type MobileDiagnosticsSnapshot,
} from "../src/mobile/diagnostics/index.js";
import type {
  GatewayNoiseEngine,
  GatewayNoiseHandshake,
} from "../src/mobile/gateway/noiseTransport.js";
import { createProductionMobileGatewayRuntime } from "../src/mobile/gateway/startup.js";
import {
  MOBILE_DIAGNOSTICS_CAPABILITY,
  MOBILE_DIAGNOSTICS_READ_GRANT,
  MOBILE_DIAGNOSTICS_SNAPSHOT_METHOD,
} from "../src/mobile/protocol/diagnosticsAdapter.js";
import {
  MOBILE_SERVICES_CAPABILITY,
  MOBILE_SERVICES_LIST_METHOD,
  MOBILE_SERVICES_READ_GRANT,
} from "../src/mobile/protocol/servicesAdapter.js";
import {
  AttentionPushOutbox,
  buildProviderPushPayload,
  OpaqueTargetHandleRegistry,
  type PushDirectoryTarget,
  type PushTargetDirectory,
} from "../src/mobile/push/index.js";
import {
  GatewayMobileServicesReadModel,
  type MobileServicesListResult,
} from "../src/mobile/services/index.js";
import type { ServiceRecord } from "../src/services.js";

const NOW = 1_800_000_000_000;
const USER = "user:test-one";
const OTHER_USER = "user:test-two";
const GATEWAY = "gw:v1:gateway-one";
const DEVICE_A = "dev:v1:device-one";
const DEVICE_B = "dev:v1:device-two";
const ROUTE = "route:v1:route-one";
const SECRET_TOKEN = ["sk", "syntheticTokenValue123456"].join("-");
const WIN_PATH = ["C:", "Users", "Example", "secret-repo"].join("\\");

const unusedNoiseEngine: GatewayNoiseEngine = {
  async createResponder(): Promise<GatewayNoiseHandshake> {
    throw new Error("noise unused in services/diagnostics test");
  },
  async close(): Promise<void> {},
};

function makeHost(overrides: Partial<HostRow> = {}): HostRow {
  return {
    id: "host-local-1",
    userId: USER,
    config: {
      name: "Workstation",
      kind: "local",
      enabled: true,
      homePath: WIN_PATH,
      sshKeyPath: `${WIN_PATH}\\id_ed25519`,
    },
    createdAt: NOW - 60_000,
    updatedAt: NOW - 1_000,
    ...overrides,
  };
}

function makeService(overrides: Partial<ServiceRecord> = {}): ServiceRecord {
  return {
    id: "svc-raw-1",
    hostLabel: "secret-host-label",
    token: "secret-service-bearer-token-value",
    userId: USER,
    hostId: "host-local-1",
    port: 5173,
    label: "Vite preview",
    createdAt: NOW - 30_000,
    lastUsedAt: NOW - 5_000,
    ...overrides,
  };
}

async function sendHello(
  connection: ReturnType<
    ReturnType<typeof createProductionMobileGatewayRuntime>["createProtocolConnection"]
  >,
) {
  await connection.receive({
    v: 1,
    type: "hello",
    clientRequestId: "00000000-0000-4000-8000-000000000011",
    protocolVersions: [1],
    client: { platform: "ios", appVersion: "1.0.0" },
  });
}

async function sendRequest(
  connection: ReturnType<
    ReturnType<typeof createProductionMobileGatewayRuntime>["createProtocolConnection"]
  >,
  delivered: ProtocolMessage[],
  method: string,
  params: Record<string, unknown> = {},
): Promise<Response> {
  const requestId = randomUUID();
  await connection.receive({
    v: 1,
    type: "request",
    requestId,
    method,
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

test("production startup registers core.services and core.diagnostics behind read grants", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  const runtime = createProductionMobileGatewayRuntime({
    database,
    masterSecret: Buffer.alloc(32, 0x42),
    gatewayVersion: "0.1.74-test",
    enabled: false,
    noiseEngine: unusedNoiseEngine,
  });
  try {
    const granted = runtime.registry.resolve({
      userId: USER,
      deviceId: DEVICE_A,
      gatewayId: runtime.gateway.gatewayId,
      grantRevision: "1",
      grants: [MOBILE_SERVICES_READ_GRANT, MOBILE_DIAGNOSTICS_READ_GRANT],
    });
    const servicesCap = granted.capabilities.find(
      (entry) => entry.id === MOBILE_SERVICES_CAPABILITY,
    );
    const diagnosticsCap = granted.capabilities.find(
      (entry) => entry.id === MOBILE_DIAGNOSTICS_CAPABILITY,
    );
    assert.equal(servicesCap?.support, "supported");
    assert.deepEqual(servicesCap?.methods, [
      { name: MOBILE_SERVICES_LIST_METHOD, revision: 1, safety: "read" },
    ]);
    assert.equal(diagnosticsCap?.support, "supported");
    assert.deepEqual(diagnosticsCap?.methods, [
      { name: MOBILE_DIAGNOSTICS_SNAPSHOT_METHOD, revision: 1, safety: "read" },
    ]);

    const ungranted = runtime.registry.resolve({
      userId: USER,
      deviceId: DEVICE_A,
      gatewayId: runtime.gateway.gatewayId,
      grantRevision: "1",
      grants: [],
    });
    assert.deepEqual(
      ungranted.capabilities.find((entry) => entry.id === MOBILE_SERVICES_CAPABILITY)
        ?.methods,
      [],
    );
    assert.deepEqual(
      ungranted.capabilities.find((entry) => entry.id === MOBILE_DIAGNOSTICS_CAPABILITY)
        ?.methods,
      [],
    );
  } finally {
    await runtime.close();
    database.close();
  }
});

test("core.services returns sanitized bounded summaries and enforces scopes and params", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  const hosts = [
    makeHost({ id: "host-a", config: { name: `Host ${SECRET_TOKEN}`, kind: "local" } }),
    makeHost({ id: "host-b", config: { name: "Remote SSH", kind: "ssh" } }),
  ];
  const services = [
    makeService({
      id: "svc-a",
      hostId: "host-a",
      port: 3000,
      label: `App ${WIN_PATH}`,
    }),
    makeService({
      id: "svc-b",
      hostId: "host-b",
      port: 8080,
      label: "API server",
    }),
    makeService({
      id: "svc-other-user",
      userId: OTHER_USER,
      hostId: "host-a",
      port: 9000,
      label: "Other tenant",
    }),
  ];
  const servicesReadModel = new GatewayMobileServicesReadModel({
    listHosts: () => hosts,
    listServices: () => services,
    hostAvailability: (_userId, host) => ({
      availability: host.id === "host-a" ? "reachable" : "offline",
      reason: host.id === "host-a" ? "connected" : "offline",
      source: "agent",
      checkedAt: NOW,
    }),
    now: () => NOW,
  });
  const runtime = createProductionMobileGatewayRuntime({
    database,
    masterSecret: Buffer.alloc(32, 0x43),
    gatewayVersion: "0.1.74-test",
    enabled: true,
    noiseEngine: unusedNoiseEngine,
    servicesReadModel,
  });
  try {
    const gatewayId = runtime.gateway.gatewayId;
    const delivered: ProtocolMessage[] = [];
    const connection = runtime.createProtocolConnection({
      auth: {
        userId: USER,
        deviceId: DEVICE_A,
        gatewayId,
        grantRevision: "1",
        grants: ["services.read", "services.open"],
        grantScopes: [
          {
            capability: "services.read",
            resource: { kind: "gateway", id: gatewayId },
            constraints: { readOnly: true },
          },
          {
            capability: "services.open",
            resource: { kind: "service", id: "svc-a" },
            constraints: {},
          },
        ],
      },
      send: async (message) => {
        delivered.push(message);
      },
    });
    await sendHello(connection);

    const response = (await sendRequest(
      connection,
      delivered,
      MOBILE_SERVICES_LIST_METHOD,
    )) as SuccessResponse;
    assert.equal(response.ok, true);
    const result = response.result as unknown as MobileServicesListResult;
    assert.equal(result.totalCount, 2);
    assert.equal(result.truncated, false);
    assert.equal(result.services.length, 2);
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes("secret-service-bearer-token-value"), false);
    assert.equal(serialized.includes("secret-host-label"), false);
    assert.equal(serialized.includes("Other tenant"), false);
    assert.equal(serialized.includes(SECRET_TOKEN), false);
    assert.equal(serialized.includes("secret-repo"), false);
    assert.equal(serialized.includes("svc-raw"), false);
    const openable = result.services.find((entry) => entry.port === 3000);
    const offline = result.services.find((entry) => entry.port === 8080);
    assert.equal(openable?.canOpen, true);
    assert.equal(openable?.state, "confirmation-required");
    assert.equal(offline?.canOpen, false);
    assert.equal(offline?.state, "host-offline");

    const badParams = (await sendRequest(
      connection,
      delivered,
      MOBILE_SERVICES_LIST_METHOD,
      { extra: true },
    )) as ErrorResponse;
    assert.equal(badParams.ok, false);
    assert.equal(badParams.error.code, "invalid_params");

    const expiredDelivered: ProtocolMessage[] = [];
    const expiredConn = runtime.createProtocolConnection({
      auth: {
        userId: USER,
        deviceId: DEVICE_A,
        gatewayId,
        grantRevision: "1",
        grants: ["services.read"],
        grantScopes: [
          {
            capability: "services.read",
            resource: { kind: "gateway", id: gatewayId },
            constraints: { readOnly: true, expiresAt: NOW - 1 },
          },
        ],
      },
      send: async (message) => {
        expiredDelivered.push(message);
      },
    });
    await sendHello(expiredConn);
    const forbidden = (await sendRequest(
      expiredConn,
      expiredDelivered,
      MOBILE_SERVICES_LIST_METHOD,
    )) as ErrorResponse;
    assert.equal(forbidden.ok, false);
    assert.equal(forbidden.error.code, "forbidden");
  } finally {
    await runtime.close();
    database.close();
  }
});

test("core.services enforces host-scoped grants and byte-budget truncation", async () => {
  const model = new GatewayMobileServicesReadModel({
    listHosts: () => [
      makeHost({ id: "host-a", config: { name: "Alpha", kind: "local" } }),
      makeHost({ id: "host-b", config: { name: "Beta", kind: "ssh" } }),
    ],
    listServices: () =>
      Array.from({ length: 12 }, (_, index) =>
        makeService({
          id: `svc-${index}`,
          hostId: index < 4 ? "host-a" : "host-b",
          port: 3000 + index,
          label: `Service ${index} ${"x".repeat(40)}`,
        }),
      ),
    hostAvailability: () => ({
      availability: "reachable",
      reason: "connected",
      source: "agent",
      checkedAt: NOW,
    }),
    now: () => NOW,
    maxControlBytes: 1_200,
  });

  const scoped = await model.listServices({
    userId: USER,
    deviceId: DEVICE_A,
    gatewayId: GATEWAY,
    grantRevision: "1",
    grants: ["services.read"],
    grantScopes: [
      {
        capability: "services.read",
        resource: { kind: "host", id: "host-a" },
        constraints: { readOnly: true },
      },
    ],
  });
  assert.equal(scoped.totalCount, 4);
  assert.equal(scoped.truncated, true);
  assert.ok(scoped.services.length < 4);
});

test("core.diagnostics returns sanitized health, transport, hosts, and capabilities", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  const diagnosticsReadModel = new GatewayMobileDiagnosticsReadModel({
    gatewayVersion: `0.1.74-${WIN_PATH}`,
    isEnabled: () => true,
    startedAt: NOW - 125_000,
    now: () => NOW,
    listHosts: () => [
      makeHost({
        id: "host-1",
        config: {
          name: `Primary ${SECRET_TOKEN}`,
          kind: "ssh",
          enabled: true,
          sshKeyPath: WIN_PATH,
        },
      }),
    ],
    listServices: () => [makeService()],
    hostAvailability: () => ({
      availability: "reachable",
      reason: "connected",
      source: "agent",
      checkedAt: NOW,
    }),
    getTransportSummary: () => ({
      relayConfigured: true,
      relayActiveRoutes: 2,
      sshEnabled: true,
      p2pEnabled: false,
      noiseReady: true,
    }),
    getCapabilities: () => [
      {
        id: "core.diagnostics",
        revision: 1,
        support: "supported",
        methods: [{ name: "diagnostics.snapshot", revision: 1, safety: "read" }],
      },
      {
        id: "core.services",
        revision: 1,
        support: "supported",
        methods: [{ name: "services.list", revision: 1, safety: "read" }],
      },
    ],
    getActiveDeviceCount: () => 3,
  });
  const runtime = createProductionMobileGatewayRuntime({
    database,
    masterSecret: Buffer.alloc(32, 0x44),
    gatewayVersion: "0.1.74-test",
    enabled: true,
    noiseEngine: unusedNoiseEngine,
    diagnosticsReadModel,
  });
  try {
    const gatewayId = runtime.gateway.gatewayId;
    const delivered: ProtocolMessage[] = [];
    const connection = runtime.createProtocolConnection({
      auth: {
        userId: USER,
        deviceId: DEVICE_A,
        gatewayId,
        grantRevision: "1",
        grants: ["gateway.status.read"],
        grantScopes: [
          {
            capability: "gateway.status.read",
            resource: { kind: "gateway", id: gatewayId },
            constraints: { readOnly: true },
          },
        ],
      },
      send: async (message) => {
        delivered.push(message);
      },
    });
    await sendHello(connection);
    const response = (await sendRequest(
      connection,
      delivered,
      MOBILE_DIAGNOSTICS_SNAPSHOT_METHOD,
    )) as SuccessResponse;
    assert.equal(response.ok, true);
    const snapshot = response.result as unknown as MobileDiagnosticsSnapshot;
    assert.equal(snapshot.health, "healthy");
    assert.equal(snapshot.uptimeSeconds, 125);
    assert.equal(snapshot.serviceCount, 1);
    assert.equal(snapshot.activeDeviceCount, 3);
    assert.deepEqual(snapshot.transport, {
      relayConfigured: true,
      relayActiveRoutes: 2,
      sshEnabled: true,
      p2pEnabled: false,
      noiseReady: true,
    });
    assert.deepEqual(snapshot.hostSummary, {
      total: 1,
      reachable: 1,
      offline: 0,
      unknown: 0,
    });
    const serialized = JSON.stringify(snapshot);
    assert.equal(serialized.includes("secret-repo"), false);
    assert.equal(serialized.includes("id_ed25519"), false);
    assert.equal(serialized.includes(SECRET_TOKEN), false);

    const badParams = (await sendRequest(
      connection,
      delivered,
      MOBILE_DIAGNOSTICS_SNAPSHOT_METHOD,
      { verbose: true },
    )) as ErrorResponse;
    assert.equal(badParams.ok, false);
    assert.equal(badParams.error.code, "invalid_params");
  } finally {
    await runtime.close();
    database.close();
  }
});

test("hideNotificationPreviews defaults false and redacts Expo/APNs/FCM payloads when enabled", () => {
  const targets: PushDirectoryTarget[] = [
    {
      userId: USER,
      deviceId: DEVICE_A,
      gatewayId: GATEWAY,
      platform: "ios",
      routeId: ROUTE,
      hideNotificationPreviews: true,
    },
    {
      userId: USER,
      deviceId: DEVICE_B,
      gatewayId: GATEWAY,
      platform: "android",
      routeId: ROUTE,
    },
  ];
  const directory: PushTargetDirectory = {
    listTargets: (gatewayId) => (gatewayId === GATEWAY ? targets : []),
  };
  let counter = 0;
  const handles = new OpaqueTargetHandleRegistry(() => {
    counter += 1;
    return `handle_${String(counter).padStart(25, "Z")}`;
  });
  let deliverySeq = 0;
  const outbox = new AttentionPushOutbox({
    directory,
    handles,
    now: () => NOW,
    makeDeliveryId: () => `delivery:v1:${String(++deliverySeq).padStart(4, "0")}`,
  });

  const enqueue = outbox.enqueue(
    {
      userId: USER,
      gatewayId: GATEWAY,
      source: {
        kind: "approval",
        hostId: "host:workstation",
        requestId: "req:sensitive-1",
      },
      target: { kind: "inbox_item", id: "inbox:sensitive-1" },
      preview: {
        title: "Run rm command in repo?",
        body: "Agent asked to run a shell command with private details",
        command: "git push --force origin main",
        path: WIN_PATH,
        pluginId: "plugin.secret.helper",
        pluginName: "Secret Helper Plugin",
        detail: "Bearer example-secret-detail",
      },
    },
    NOW,
  );
  assert.equal(enqueue.status, "enqueued");
  if (enqueue.status !== "enqueued") return;

  const claimed = outbox.claimDue(10, NOW);
  assert.equal(claimed.length, 2);
  const privateClaim = claimed.find((entry) => entry.deviceId === DEVICE_A)!;
  const publicClaim = claimed.find((entry) => entry.deviceId === DEVICE_B)!;
  assert.equal(privateClaim.hideNotificationPreviews, true);
  assert.equal(publicClaim.hideNotificationPreviews, false);

  for (const provider of ["expo", "apns", "fcm"] as const) {
    const hiddenPayload = outbox.buildProviderPayload(privateClaim.deliveryId, provider);
    assert.ok(hiddenPayload);
    const hiddenJson = JSON.stringify(hiddenPayload);
    assert.equal(hiddenJson.includes(privateClaim.targetHandle), true);
    assert.equal(hiddenJson.includes("approval"), true);
    assert.equal(hiddenJson.includes("Run rm command"), false);
    assert.equal(hiddenJson.includes("git push --force"), false);
    assert.equal(hiddenJson.includes("secret-repo"), false);
    assert.equal(hiddenJson.includes("plugin.secret.helper"), false);
    assert.equal(hiddenJson.includes("Secret Helper Plugin"), false);
    assert.equal(hiddenJson.includes("Bearer example-secret-detail"), false);
    if (hiddenPayload.provider === "apns") {
      assert.equal(hiddenPayload.aps["mutable-content"], 0);
    }

    const visiblePayload = outbox.buildProviderPayload(publicClaim.deliveryId, provider);
    assert.ok(visiblePayload);
    const visibleJson = JSON.stringify(visiblePayload);
    assert.equal(visibleJson.includes("Run rm command in repo?"), true);
    assert.equal(visibleJson.includes("git push --force origin main"), true);
    assert.equal(visibleJson.includes("plugin.secret.helper"), true);
  }

  const directOverride = buildProviderPushPayload({
    provider: "fcm",
    delivery: publicClaim,
    eventCategory: "failure",
    hideNotificationPreviews: true,
    preview: {
      title: "Secret failure message",
      command: "deploy-prod",
      path: WIN_PATH,
      pluginName: "Deployer",
    },
  });
  const directJson = JSON.stringify(directOverride);
  assert.equal(directJson.includes(publicClaim.targetHandle), true);
  assert.equal(directJson.includes("failure"), true);
  assert.equal(directJson.includes("Secret failure message"), false);
  assert.equal(directJson.includes("deploy-prod"), false);
  assert.equal(directJson.includes("secret-repo"), false);
  assert.equal(directJson.includes("Deployer"), false);
});

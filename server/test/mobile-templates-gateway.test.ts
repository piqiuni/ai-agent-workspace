import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
import { createProductionMobileGatewayRuntime } from "../src/mobile/gateway/startup.js";
import type {
  GatewayNoiseEngine,
  GatewayNoiseHandshake,
} from "../src/mobile/gateway/noiseTransport.js";
import {
  MOBILE_TEMPLATES_CAPABILITY,
  MOBILE_TEMPLATES_LIST_METHOD,
  MOBILE_TEMPLATES_READ_GRANT,
} from "../src/mobile/protocol/templatesAdapter.js";
import { GatewayMobileTemplatesReadModel } from "../src/mobile/templates/readModel.js";

const unusedNoiseEngine: GatewayNoiseEngine = {
  async createResponder(): Promise<GatewayNoiseHandshake> {
    throw new Error("noise unused in templates gateway test");
  },
  async close(): Promise<void> {},
};

function writePluginManifest(
  dataDir: string,
  dirName: string,
  manifest: Record<string, unknown>,
): void {
  const pluginDir = path.join(dataDir, "plugins", dirName);
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(
    path.join(pluginDir, "plugin.json"),
    JSON.stringify(manifest, null, 2),
    "utf8",
  );
}

async function sendHello(
  connection: ReturnType<ReturnType<typeof createProductionMobileGatewayRuntime>["createProtocolConnection"]>,
) {
  await connection.receive({
    v: 1,
    type: "hello",
    clientRequestId: "00000000-0000-4000-8000-000000000001",
    protocolVersions: [1],
    client: { platform: "ios", appVersion: "1.0.0" },
  });
}

async function sendList(
  connection: ReturnType<ReturnType<typeof createProductionMobileGatewayRuntime>["createProtocolConnection"]>,
  delivered: ProtocolMessage[],
): Promise<Response> {
  const requestId = randomUUID();
  await connection.receive({
    v: 1,
    type: "request",
    requestId,
    method: MOBILE_TEMPLATES_LIST_METHOD,
    params: {},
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

test("production startup registers core.templates behind templates.read", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  const runtime = createProductionMobileGatewayRuntime({
    database,
    masterSecret: Buffer.alloc(32, 0x51),
    gatewayVersion: "0.1.73-test",
    enabled: false,
    noiseEngine: unusedNoiseEngine,
  });
  try {
    const granted = runtime.registry.resolve({
      userId: "user-1",
      deviceId: "dev-1",
      gatewayId: runtime.gateway.gatewayId,
      grantRevision: "1",
      grants: [MOBILE_TEMPLATES_READ_GRANT],
    });
    const cap = granted.capabilities.find(
      (entry) => entry.id === MOBILE_TEMPLATES_CAPABILITY,
    );
    assert.equal(cap?.support, "supported");
    assert.deepEqual(cap?.methods, [
      { name: MOBILE_TEMPLATES_LIST_METHOD, revision: 1, safety: "read" },
    ]);
    const ungranted = runtime.registry.resolve({
      userId: "user-1",
      deviceId: "dev-1",
      gatewayId: runtime.gateway.gatewayId,
      grantRevision: "1",
      grants: [],
    });
    assert.deepEqual(
      ungranted.capabilities.find((entry) => entry.id === MOBILE_TEMPLATES_CAPABILITY)
        ?.methods,
      [],
    );
  } finally {
    await runtime.close();
    database.close();
  }
});

test("end-to-end templates catalog isolates per-user enablement and blocks revoked devices", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-tpl-gw-"));
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  writePluginManifest(dataDir, "team-review", {
    schemaVersion: "sovrel-plugin-v2",
    id: "team-review",
    version: "1.0.0",
    displayName: "Team Review Plugin",
    description: "Review prompts",
    entrySlot: "extensions",
    capabilities: ["prompt-templates"],
    promptTemplates: [
      {
        id: "audit",
        title: "Boundary audit",
        description: "Check C:\\Users\\Alice\\secret.txt",
        category: "Security",
        prompt: "Review diff; never print sk-synthetic123456.",
        targetProvider: "codex",
      },
    ],
  });

  const enablementByUser = new Map<string, Record<string, boolean>>([
    ["user-a", { "team-review": false }],
    ["user-b", {}],
  ]);

  let releaseDiscovery: (() => void) | null = null;
  let blockNext = false;
  let inflightError: unknown = null;
  const { discoverLocalPlugins } = await import("../src/plugins/manifestDiscovery.js");
  const baseModel = new GatewayMobileTemplatesReadModel({
    discoverOptions: { dataDir },
    discoverPlugins: async (options) => {
      if (blockNext) {
        await new Promise<void>((resolve) => {
          releaseDiscovery = resolve;
        });
      }
      return discoverLocalPlugins(options);
    },
    readEnablement: (userId) => ({
      preferences: enablementByUser.get(userId) ?? {},
    }),
  });
  const model = {
    async listTemplates(
      auth: Parameters<typeof baseModel.listTemplates>[0],
      signal?: AbortSignal,
    ) {
      try {
        return await baseModel.listTemplates(auth, signal);
      } catch (error) {
        if (blockNext) inflightError = error;
        throw error;
      }
    },
  };

  const runtime = createProductionMobileGatewayRuntime({
    database,
    masterSecret: Buffer.alloc(32, 0x52),
    gatewayVersion: "0.1.73-test",
    enabled: true,
    noiseEngine: unusedNoiseEngine,
    templatesReadModel: model,
  });

  const deliveredA: ProtocolMessage[] = [];
  const deliveredB: ProtocolMessage[] = [];
  const connA = runtime.createProtocolConnection({
    auth: {
      userId: "user-a",
      deviceId: "dev-a",
      gatewayId: runtime.gateway.gatewayId,
      grantRevision: "1",
      grants: [MOBILE_TEMPLATES_READ_GRANT],
      grantScopes: [
        {
          capability: MOBILE_TEMPLATES_READ_GRANT,
          resource: { kind: "gateway", id: runtime.gateway.gatewayId },
          constraints: { readOnly: true },
        },
      ],
    },
    send: (message) => {
      deliveredA.push(message);
    },
  });
  const connB = runtime.createProtocolConnection({
    auth: {
      userId: "user-b",
      deviceId: "dev-b",
      gatewayId: runtime.gateway.gatewayId,
      grantRevision: "1",
      grants: [MOBILE_TEMPLATES_READ_GRANT],
      grantScopes: [
        {
          capability: MOBILE_TEMPLATES_READ_GRANT,
          resource: { kind: "gateway", id: runtime.gateway.gatewayId },
          constraints: { readOnly: true },
        },
      ],
    },
    send: (message) => {
      deliveredB.push(message);
    },
  });

  try {
    await sendHello(connA);
    await sendHello(connB);

    const resA = await sendList(connA, deliveredA);
    assert.equal(resA.ok, true);
    assert.deepEqual((resA as SuccessResponse).result, {
      templates: [],
      truncated: false,
    });

    const resB = await sendList(connB, deliveredB);
    assert.equal(resB.ok, true);
    const resultB = (resB as SuccessResponse).result as {
      templates: Array<{ id: string; title: string; description: string; prompt: string }>;
      truncated: boolean;
    };
    assert.equal(resultB.truncated, false);
    assert.equal(resultB.templates.length, 1);
    assert.match(resultB.templates[0]!.id, /^tpl-[0-9a-f]{16}$/);
    assert.equal(resultB.templates[0]!.description.includes("Alice"), false);
    assert.equal(resultB.templates[0]!.prompt.includes("sk-synthetic123456"), false);
    assert.equal(JSON.stringify(resultB).includes("team-review"), false);

    // Mid-flight revocation aborts the active request with authorization_revoked,
    // suppresses any response on the closed connection, and ignores subsequent calls.
    blockNext = true;
    const inflightReqId = randomUUID();
    const inflight = connB.receive({
      v: 1,
      type: "request",
      requestId: inflightReqId,
      method: MOBILE_TEMPLATES_LIST_METHOD,
      params: {},
    });
    await new Promise((resolve) => setImmediate(resolve));
    await connB.invalidateAuthorization();
    releaseDiscovery?.();
    await inflight;

    assert.equal(
      inflightError instanceof Error && inflightError.message === "mobile.error.authorization_revoked",
      true,
    );
    const inflightResponse = deliveredB.find(
      (message): message is Response =>
        message.type === "response" && message.replyTo === inflightReqId,
    );
    assert.equal(inflightResponse, undefined);

    blockNext = false;
    const afterReqId = randomUUID();
    await connB.receive({
      v: 1,
      type: "request",
      requestId: afterReqId,
      method: MOBILE_TEMPLATES_LIST_METHOD,
      params: {},
    });
    const afterResponse = deliveredB.find(
      (message): message is Response =>
        message.type === "response" && message.replyTo === afterReqId,
    );
    assert.equal(afterResponse, undefined);
    assert.equal(
      deliveredB.some((message) => message.type === "response" && message.replyTo !== afterReqId && message.replyTo !== inflightReqId && message.ok && JSON.stringify(message).includes("Boundary audit")) &&
        deliveredB.filter((message) => message.type === "response").length === 1,
      true,
    );
  } finally {
    releaseDiscovery?.();
    await runtime.close();
    database.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

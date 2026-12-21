import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ensureModelGatewaySchema } from "../src/db/modelGatewaySchema.js";
import { SqliteModelEndpointRepository } from "../src/db/modelGatewayRepository.js";
import { ModelGatewayError } from "../src/modelGateway/errors.js";
import { ModelEndpointService } from "../src/modelGateway/service.js";
import type {
  CreateModelEndpointInput,
  ModelEndpointServiceOptions,
} from "../src/modelGateway/types.js";

const MASTER = Buffer.alloc(32, 0x37);
const SECRET = "sk-model-gateway-secret-a9876";

interface Context {
  db: DatabaseSync;
  repository: SqliteModelEndpointRepository;
  service: ModelEndpointService;
  newService: (overrides?: Partial<ModelEndpointServiceOptions>) => ModelEndpointService;
}

function setup(clockStart = 1_000): Context {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL
    );
  `);
  db.prepare("INSERT INTO users (id, username) VALUES (?, ?)").run("user-a", "user-a");
  db.prepare("INSERT INTO users (id, username) VALUES (?, ?)").run("user-b", "user-b");
  ensureModelGatewaySchema(db);
  const repository = new SqliteModelEndpointRepository(db);
  let clock = clockStart;
  let idCounter = 0;
  const createService = (overrides: Partial<ModelEndpointServiceOptions> = {}) =>
    new ModelEndpointService({
      repository,
      getMasterSecret: () => MASTER,
      now: () => {
        clock += 1;
        return clock;
      },
      newEndpointId: () => {
        idCounter += 1;
        return `me:v1:00000000-0000-4000-8000-${idCounter.toString(16).padStart(12, "0")}`;
      },
      ...overrides,
    });
  return {
    db,
    repository,
    service: createService(),
    newService: createService,
  };
}

function publicInput(
  overrides: Partial<CreateModelEndpointInput> = {},
): CreateModelEndpointInput {
  return {
    displayName: "Primary Model",
    protocol: "openai-compatible-chat",
    baseUrl: "HTTPS://API.Example.COM:443/v1/",
    networkClass: "public-https",
    authMode: "bearer",
    credential: SECRET,
    models: [
      {
        modelId: "model-a",
        capabilities: {
          streaming: "supported",
          toolCalling: "unknown",
        },
      },
    ],
    ...overrides,
  };
}

function expectCode(operation: () => unknown, code: string, status?: number): void {
  assert.throws(
    operation,
    (error: unknown) =>
      error instanceof ModelGatewayError &&
      error.code === code &&
      (status === undefined || error.status === status),
  );
}

async function expectCodeAsync(operation: () => Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(
    operation,
    (error: unknown) => error instanceof ModelGatewayError && error.code === code,
  );
}

test("creates an encrypted endpoint, exposes safe projections, and scopes credential use", async () => {
  const ctx = setup();
  try {
    const created = ctx.service.createEndpoint("user-a", publicInput());
    assert.equal(created.id, "me:v1:00000000-0000-4000-8000-000000000001");
    assert.equal(created.revision, 1);
    assert.equal(created.credentialRevision, 1);
    assert.equal(created.credentialConfigured, true);
    assert.equal(created.credentialHint, "••••9876");
    assert.equal(created.enabled, true);
    assert.equal(created.baseUrl, "https://api.example.com/v1");
    assert.equal(created.models[0]!.capabilities.streaming, "supported");
    assert.equal(created.models[0]!.capabilities.imageInput, "unknown");
    assert.equal(created.models[0]!.source, "manual");

    const credentialRow = ctx.db
      .prepare("SELECT * FROM model_gateway_credentials WHERE user_id = ? AND endpoint_id = ?")
      .get("user-a", created.id) as Record<string, unknown>;
    assert.ok(String(credentialRow.envelope).startsWith("v1."));
    assert.equal(JSON.stringify(credentialRow).includes(SECRET), false);
    assert.equal(JSON.stringify(created).includes(SECRET), false);

    const projection = ctx.service.getPublicProjection("user-a", created.id);
    assert.equal(projection.available, true);
    assert.equal(JSON.stringify(projection).includes(SECRET), false);
    assert.equal(JSON.stringify(projection).includes("api.example.com"), false);
    assert.equal("baseUrl" in projection, false);
    assert.equal("authMode" in projection, false);
    assert.equal("credentialHint" in projection, false);
    assert.equal("credentialRevision" in projection, false);

    let liveBuffer: Buffer | null = null;
    const result = await ctx.service.withCredential(
      "user-a",
      created.id,
      async (credential, endpoint) => {
        liveBuffer = credential;
        assert.equal(credential.toString("utf8"), SECRET);
        assert.equal(endpoint.baseUrl, "https://api.example.com/v1");
        await Promise.resolve();
        return endpoint.id;
      },
    );
    assert.equal(result, created.id);
    assert.ok(liveBuffer);
    assert.equal((liveBuffer as Buffer).every((byte) => byte === 0), true);

    expectCode(
      () => ctx.service.getEndpoint("user-b", created.id),
      "model_endpoint_not_found",
      404,
    );
  } finally {
    ctx.db.close();
  }
});

test("keeps unconfigured endpoints disabled and supports set, rotate, clear, and re-enable", async () => {
  const ctx = setup();
  try {
    const input = publicInput({ credential: undefined });
    const created = ctx.service.createEndpoint("user-a", input);
    assert.equal(created.enabled, false);
    assert.equal(created.credentialConfigured, false);
    assert.equal(ctx.service.getPublicProjection("user-a", created.id).available, false);
    expectCode(
      () => ctx.service.updateEndpoint("user-a", created.id, { expectedRevision: 1, enabled: true }),
      "credential_required",
      409,
    );

    const first = ctx.service.setCredential("user-a", created.id, {
      expectedCredentialRevision: null,
      credential: `  ${SECRET}\n`,
    });
    assert.equal(first.credentialRevision, 1);
    assert.equal(first.revision, 2);
    assert.equal(first.enabled, false);
    expectCode(
      () =>
        ctx.service.setCredential("user-a", created.id, {
          expectedCredentialRevision: null,
          credential: "sk-another-secret",
        }),
      "credential_revision_conflict",
      409,
    );

    const enabled = ctx.service.updateEndpoint("user-a", created.id, {
      expectedRevision: 2,
      enabled: true,
    });
    assert.equal(enabled.enabled, true);
    assert.equal(enabled.revision, 3);

    const rotated = ctx.service.setCredential("user-a", created.id, {
      expectedCredentialRevision: 1,
      credential: "sk-rotated-secret-4321",
    });
    assert.equal(rotated.credentialRevision, 2);
    assert.equal(rotated.credentialHint, "••••4321");
    assert.equal(rotated.revision, 4);
    await ctx.service.withCredential("user-a", created.id, async (bytes) => {
      assert.equal(bytes.toString("utf8"), "sk-rotated-secret-4321");
    });

    assert.throws(
      () =>
        ctx.service.clearCredential("user-a", created.id, {
          expectedCredentialRevision: 2,
          confirm: false,
        } as unknown as { expectedCredentialRevision: number; confirm: true }),
      (error: unknown) =>
        error instanceof ModelGatewayError &&
        error.code === "credential_clear_confirmation_required",
    );
    const cleared = ctx.service.clearCredential("user-a", created.id, {
      expectedCredentialRevision: 2,
      confirm: true,
    });
    assert.equal(cleared.enabled, false);
    assert.equal(cleared.credentialConfigured, false);
    assert.equal(cleared.credentialRevision, null);
    assert.equal(cleared.revision, 5);
    assert.equal(ctx.repository.getCredential("user-a", created.id), null);
    await expectCodeAsync(
      () => ctx.service.withCredential("user-a", created.id, async () => "never"),
      "credential_unavailable",
    );
    expectCode(
      () => ctx.service.clearCredential("user-a", created.id, {
        expectedCredentialRevision: 2,
        confirm: true,
      }),
      "credential_not_found",
      404,
    );
  } finally {
    ctx.db.close();
  }
});

test("enforces revisions, protocol credential rotation, user isolation, and cascade delete", () => {
  const ctx = setup();
  try {
    const created = ctx.service.createEndpoint("user-a", publicInput());
    const renamed = ctx.service.updateEndpoint("user-a", created.id, {
      expectedRevision: 1,
      displayName: "Renamed Endpoint",
    });
    assert.equal(renamed.revision, 2);
    expectCode(
      () =>
        ctx.service.updateEndpoint("user-a", created.id, {
          expectedRevision: 1,
          displayName: "Stale",
        }),
      "model_endpoint_revision_conflict",
      409,
    );
    expectCode(
      () =>
        ctx.service.updateEndpoint("user-b", created.id, {
          expectedRevision: 2,
          displayName: "Cross-user",
        }),
      "model_endpoint_not_found",
      404,
    );
    expectCode(
      () =>
        ctx.service.updateEndpoint("user-a", created.id, {
          expectedRevision: 2,
          protocol: "anthropic-messages",
          authMode: "anthropic-api-key",
        }),
      "credential_rotation_required",
      409,
    );

    const cleared = ctx.service.clearCredential("user-a", created.id, {
      expectedCredentialRevision: 1,
      confirm: true,
    });
    assert.equal(cleared.revision, 3);
    const changed = ctx.service.updateEndpoint("user-a", created.id, {
      expectedRevision: 3,
      protocol: "anthropic-messages",
      authMode: "none",
      networkClass: "loopback",
      baseUrl: "http://localhost:11434/v1/",
    });
    assert.equal(changed.protocol, "anthropic-messages");
    assert.equal(changed.authMode, "none");
    assert.equal(changed.revision, 4);
    expectCode(
      () =>
        ctx.service.setCredential("user-a", created.id, {
          expectedCredentialRevision: null,
          credential: "not-allowed",
        }),
      "invalid_credential",
      400,
    );

    expectCode(
      () => ctx.service.deleteEndpoint("user-a", created.id, { expectedRevision: 3 }),
      "model_endpoint_revision_conflict",
      409,
    );
    expectCode(
      () => ctx.service.deleteEndpoint("user-b", created.id, { expectedRevision: 4 }),
      "model_endpoint_not_found",
      404,
    );
    ctx.service.deleteEndpoint("user-a", created.id, { expectedRevision: 4 });
    expectCode(
      () => ctx.service.getEndpoint("user-a", created.id),
      "model_endpoint_not_found",
      404,
    );
  } finally {
    ctx.db.close();
  }
});

test("deletes endpoint and credential together and never exposes another user's list", () => {
  const ctx = setup();
  try {
    const a = ctx.service.createEndpoint("user-a", publicInput());
    const b = ctx.service.createEndpoint("user-b", publicInput({ displayName: "B Model" }));
    expectCode(
      () => ctx.service.deleteEndpoint("user-b", a.id, { expectedRevision: 1 }),
      "model_endpoint_not_found",
      404,
    );
    ctx.service.deleteEndpoint("user-a", a.id, { expectedRevision: 1 });
    expectCode(
      () => ctx.service.getEndpoint("user-a", a.id),
      "model_endpoint_not_found",
      404,
    );
    const credentialCount = ctx.db
      .prepare("SELECT COUNT(*) AS count FROM model_gateway_credentials WHERE endpoint_id = ?")
      .get(a.id) as { count: number };
    assert.equal(Number(credentialCount.count), 0);

    const listA = ctx.service.listEndpoints("user-a");
    assert.equal(listA.length, 0);
    const listB = ctx.service.listEndpoints("user-b", { limit: 10, offset: 0 });
    assert.deepEqual(listB.map((item) => item.id), [b.id]);
    assert.equal(ctx.service.listPublicProjection("user-a").length, 0);
  } finally {
    ctx.db.close();
  }
});

test("supports unauthenticated loopback endpoints while validating requests and models", () => {
  const ctx = setup();
  try {
    const local = ctx.service.createEndpoint("user-a", {
      displayName: "Local Ollama",
      protocol: "openai-compatible-chat",
      baseUrl: "http://127.0.0.1:11434/v1/",
      networkClass: "loopback",
      authMode: "none",
      models: [{ modelId: "qwen-local" }],
      timeouts: { connectTimeoutMs: 2_000 },
    });
    assert.equal(local.enabled, true);
    assert.equal(local.credentialConfigured, false);
    assert.equal(local.credentialRevision, null);
    assert.equal(local.baseUrl, "http://127.0.0.1:11434/v1");
    assert.equal(local.timeouts.connectTimeoutMs, 2_000);
    assert.equal(local.timeouts.firstEventTimeoutMs, 60_000);
    assert.equal(local.models[0]!.capabilities.toolCalling, "unknown");
    assert.equal(ctx.service.getPublicProjection("user-a", local.id).available, true);

    expectCode(
      () =>
        ctx.service.createEndpoint("user-a", {
          ...publicInput(),
          baseUrl: "http://api.example.com/v1",
        }),
      "network_policy_mismatch",
      400,
    );
    expectCode(
      () =>
        ctx.service.createEndpoint("user-a", {
          ...publicInput(),
          authMode: "none",
          credential: undefined,
        }),
      "protocol_auth_mismatch",
      400,
    );
    expectCode(
      () =>
        ctx.service.createEndpoint("user-a", {
          ...publicInput(),
          unexpected: true,
        } as unknown as CreateModelEndpointInput),
      "invalid_request",
      400,
    );
    expectCode(
      () =>
        ctx.service.createEndpoint("user-a", {
          ...publicInput(),
          models: [{ modelId: "same" }, { modelId: "same" }],
        }),
      "invalid_models",
      400,
    );
    expectCode(
      () =>
        ctx.service.createEndpoint("user-a", {
          ...publicInput(),
          models: [{ modelId: "m", capabilities: { madeUp: "supported" } } as never],
        }),
      "invalid_models",
      400,
    );
    expectCode(
      () =>
        ctx.service.createEndpoint("user-a", {
          ...publicInput(),
          timeouts: { connectTimeoutMs: 999 },
        }),
      "invalid_timeout",
      400,
    );
    expectCode(
      () => ctx.service.createEndpoint("user-a", { ...publicInput(), displayName: "  " }),
      "invalid_display_name",
      400,
    );
  } finally {
    ctx.db.close();
  }
});

test("detects corrupted envelopes/rows and unavailable master-secret providers", async () => {
  const ctx = setup();
  try {
    const endpoint = ctx.service.createEndpoint("user-a", publicInput());
    ctx.db
      .prepare(
        "UPDATE model_gateway_credentials SET envelope = ? WHERE user_id = ? AND endpoint_id = ?",
      )
      .run("v1.malformed.malformed.malformed", "user-a", endpoint.id);
    await expectCodeAsync(
      () => ctx.service.withCredential("user-a", endpoint.id, async () => "never"),
      "credential_corrupt",
    );

    const wrongMaster = ctx.newService({ getMasterSecret: () => Buffer.alloc(32, 0x44) });
    await expectCodeAsync(
      () => wrongMaster.withCredential("user-a", endpoint.id, async () => "never"),
      "credential_corrupt",
    );
    const noMaster = ctx.newService({
      getMasterSecret: () => {
        throw new Error("provider unavailable");
      },
    });
    expectCode(
      () =>
        noMaster.createEndpoint("user-a", {
          ...publicInput({ displayName: "No Master" }),
          credential: "sk-needs-vault",
        }),
      "credential_unavailable",
      503,
    );

    ctx.db
      .prepare("UPDATE model_gateway_endpoints SET models_json = ? WHERE user_id = ? AND id = ?")
      .run("{not-json", "user-a", endpoint.id);
    expectCode(
      () => ctx.service.getEndpoint("user-a", endpoint.id),
      "model_endpoint_corrupt",
      500,
    );
  } finally {
    ctx.db.close();
  }
});

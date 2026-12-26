import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wave-4-studio-tasks-"));
process.env.CODEX_HUB_DATA = tmpRoot;
process.env.CODEX_HUB_SECRET = "wave-4-studio-tasks-test-secret!!";

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const { ensureModelGatewaySchema } = await import("../src/db/modelGatewaySchema.js");
const { SqliteModelEndpointRepository } = await import("../src/db/modelGatewayRepository.js");
const { ModelEndpointService } = await import("../src/modelGateway/service.js");
const { generateStudioImages, parseReferenceImages, updateImageStudioSettings } = await import(
  "../src/imageStudio/service.js"
);
const { createImageStudioRouter } = await import("../src/routes/imageStudio.js");
const { tasksRouter } = await import("../src/routes/tasks.js");
const { inferProviderFromThreadId, projectTasks } = await import("../src/taskProjection.js");

const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360606060000000050001a5f645400000000049454e44ae426082",
  "hex",
);
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG.toString("base64")}`;

const TEST_MASTER_SECRET = Buffer.from("wave-4-master-secret-32-bytes!!!!", "utf8");

function cookieApp(mountPath: string, router: express.Router): express.Express {
  const app = express();
  app.use((req, _res, next) => {
    const out: Record<string, string> = {};
    for (const part of String(req.headers.cookie ?? "").split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
    (req as express.Request & { cookies: Record<string, string> }).cookies = out;
    next();
  });
  app.use(express.json({ limit: "8mb" }));
  app.use(mountPath, router);
  return app;
}

dbMod.createUser({ id: "w4-user", username: "w4-tester", passwordHash: "hash", role: "member" });
dbMod.insertHost("w4-user", "w4-host", { name: "W4 Host", kind: "ws", wsUrl: "ws://127.0.0.1:9" });
dbMod.insertHost("w4-user", "w4-other-host", { name: "W4 Other", kind: "ws", wsUrl: "ws://127.0.0.1:10" });

const cookie = `ch_session=${authMod.createSessionToken("w4-user")}`;

test.after(() => {
  try {
    dbMod.db.close();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* ignore */
  }
});

test("Image Studio settings persist modelEndpointId and GET /settings exposes modelEndpoints", async () => {
  ensureModelGatewaySchema(dbMod.db);
  const repo = new SqliteModelEndpointRepository(dbMod.db);
  const endpointService = new ModelEndpointService({
    repository: repo,
    getMasterSecret: () => TEST_MASTER_SECRET,
  });
  const created = endpointService.createEndpoint("w4-user", {
    displayName: "Shared OpenAI Endpoint",
    protocol: "openai-compatible-chat",
    baseUrl: "http://127.0.0.1:18499/v1",
    networkClass: "loopback",
    authMode: "bearer",
    models: [{ modelId: "gpt-4.1", capabilities: { streaming: "supported", toolCalling: "unsupported" } }],
  });
  const withCred = endpointService.setCredential("w4-user", created.id, {
    expectedCredentialRevision: null,
    credential: "sk-vault-shared-key",
  });
  const endpoint = endpointService.updateEndpoint("w4-user", created.id, {
    expectedRevision: withCred.revision,
    enabled: true,
  });

  const saved = updateImageStudioSettings(
    "w4-user",
    {
      activeProvider: "openai-compatible",
      providers: {
        "openai-compatible": {
          model: "gpt-image-1",
          modelEndpointId: endpoint.id,
        },
      },
    },
    TEST_MASTER_SECRET,
  );
  assert.equal(saved.providers["openai-compatible"].modelEndpointId, endpoint.id);

  const app = cookieApp("/api/image-studio", createImageStudioRouter({ masterSecret: TEST_MASTER_SECRET }));
  const { server, url } = await listenOnEphemeralPort(() => createServer(app));
  try {
    const res = await fetch(`${url}/api/image-studio/settings`, { headers: { cookie } });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      settings: { providers: { "openai-compatible": { modelEndpointId: string | null } } };
      modelEndpoints: Array<{ id: string }>;
    };
    assert.equal(body.settings.providers["openai-compatible"].modelEndpointId, endpoint.id);
    assert.ok(Array.isArray(body.modelEndpoints));
    assert.ok(body.modelEndpoints.some((entry) => entry.id === endpoint.id));
  } finally {
    server.close();
    await once(server, "close").catch(() => undefined);
  }
});

test("parseReferenceImages validates magic bytes and generate rejects gemini-imagen with refs", async () => {
  const valid = parseReferenceImages([{ name: "ref.png", dataUrl: TINY_PNG_DATA_URL }]);
  assert.equal(valid.length, 1);
  assert.equal(valid[0]!.mime, "image/png");

  const fakePng = `data:image/png;base64,${Buffer.from("not-really-a-png-file").toString("base64")}`;
  assert.throws(() => parseReferenceImages([{ name: "bad.png", dataUrl: fakePng }]));

  await assert.rejects(
    () =>
      generateStudioImages(
        "w4-user",
        {
          provider: "gemini-imagen",
          prompt: "Edit this image",
          referenceImages: [{ name: "ref.png", dataUrl: TINY_PNG_DATA_URL }],
        },
        { dataDir: tmpRoot, masterSecret: TEST_MASTER_SECRET },
      ),
    (err: unknown) => {
      const e = err as { status?: number; code?: string };
      return e.status === 400 && e.code === "reference_images_unsupported";
    },
  );
});

test("OpenAI-compatible uses multipart /images/edits with linked vault endpoint and persists referenceImageCount", async () => {
  const seen: Array<{ url: string; auth: string | null; isFormData: boolean; hasImage: boolean }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const reqUrl = String(input);
    const headers = new Headers(init?.headers);
    const body = init?.body;
    const isFormData = body instanceof FormData;
    seen.push({
      url: reqUrl,
      auth: headers.get("Authorization"),
      isFormData,
      hasImage: isFormData ? body.has("image") || body.has("image[]") : false,
    });
    return new Response(
      JSON.stringify({ data: [{ b64_json: TINY_PNG.toString("base64"), revised_prompt: "edited" }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const result = await generateStudioImages(
    "w4-user",
    {
      provider: "openai-compatible",
      model: "gpt-image-1",
      prompt: "Add warm sunlight",
      n: 1,
      referenceImages: [{ name: "seed.png", dataUrl: TINY_PNG_DATA_URL }],
    },
    { fetchImpl: fakeFetch, dataDir: tmpRoot, masterSecret: TEST_MASTER_SECRET },
  );

  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.url, "http://127.0.0.1:18499/v1/images/edits");
  assert.equal(seen[0]!.auth, "Bearer sk-vault-shared-key");
  assert.equal(seen[0]!.isFormData, true);
  assert.equal(seen[0]!.hasImage, true);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0]!.params.referenceImageCount, 1);
});

test("Gemini generateContent prepends inlineData parts for reference images", async () => {
  updateImageStudioSettings(
    "w4-user",
    {
      providers: {
        "gemini-generate": {
          apiBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
          model: "gemini-2.0-flash-exp-image-generation",
          apiKey: "gm-test-key-1234",
          modelEndpointId: null,
        },
      },
    },
    TEST_MASTER_SECRET,
  );

  let capturedBody: Record<string, unknown> | null = null;
  const fakeFetch: typeof fetch = async (_input, init) => {
    capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        candidates: [
          { content: { parts: [{ inlineData: { mimeType: "image/png", data: TINY_PNG.toString("base64") } }] } },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const result = await generateStudioImages(
    "w4-user",
    {
      provider: "gemini-generate",
      prompt: "Turn into watercolor",
      n: 1,
      referenceImages: [{ name: "ref.png", dataUrl: TINY_PNG_DATA_URL }],
    },
    { fetchImpl: fakeFetch, dataDir: tmpRoot, masterSecret: TEST_MASTER_SECRET },
  );

  assert.equal(result.items[0]!.params.referenceImageCount, 1);
  const contents = (capturedBody?.contents as Array<{ parts: Array<Record<string, unknown>> }>) ?? [];
  assert.equal(contents.length, 1);
  assert.ok(contents[0]!.parts[0]!.inlineData, "first part should be inlineData");
  assert.equal(contents[0]!.parts[1]!.text, "Turn into watercolor");
});

test("inferProviderFromThreadId and errorMessage projection bound errors cleanly", () => {
  assert.equal(inferProviderFromThreadId("agy:conv-123"), "agy");
  assert.equal(inferProviderFromThreadId("claude:session-456"), "claude-code");
  assert.equal(inferProviderFromThreadId("550e8400-e29b-41d4-a716-446655440000"), "codex");

  const longError = "E".repeat(240);
  const hosts = dbMod.listHosts("w4-user");
  const projected = projectTasks({
    userId: "w4-user",
    hosts,
    availability: new Map([["w4-host", { availability: "reachable", freshness: "live" }]]),
    turnActivity: [],
    turnFailures: [
      {
        id: "tf-1",
        userId: "w4-user",
        hostId: "w4-host",
        threadId: "agy:conv-1",
        turnId: "turn-1",
        status: "failed",
        errorCode: "provider_error",
        error: longError,
        at: Date.now(),
      },
    ],
    delegationRuns: [],
    queuedMessages: [],
    pendingApprovals: [],
    delegationSources: new Map(),
    titleForThread: () => null,
  });

  assert.equal(projected.length, 1);
  assert.equal(projected[0]!.provider, "agy");
  assert.ok(projected[0]!.errorMessage && projected[0]!.errorMessage.length <= 160);
});

test("POST /api/tasks/clear-failed clears failed records while keeping running records", async () => {
  const now = Date.now();
  dbMod.recordTurnActivity({
    userId: "w4-user",
    hostId: "w4-host",
    threadId: "codex-run",
    turnId: "t-run",
    status: "running",
    at: now,
  });
  dbMod.recordTurnActivity({
    userId: "w4-user",
    hostId: "w4-host",
    threadId: "codex-fail",
    turnId: "t-fail",
    status: "failed",
    at: now,
  });
  dbMod.recordTurnFailure({
    userId: "w4-user",
    hostId: "w4-host",
    threadId: "codex-fail",
    turnId: "t-fail",
    status: "failed",
    errorCode: "turn_failed",
    error: "boom",
    at: now,
  });
  dbMod.recordTurnFailure({
    userId: "w4-user",
    hostId: "w4-other-host",
    threadId: "codex-other",
    turnId: "t-other",
    status: "failed",
    errorCode: "turn_failed",
    error: "other boom",
    at: now,
  });

  const app = cookieApp("/api/tasks", tasksRouter);
  const { server, url } = await listenOnEphemeralPort(() => createServer(app));
  try {
    const clearOne = await fetch(`${url}/api/tasks/clear-failed`, {
      method: "POST",
      headers: { cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ hostId: "w4-host" }),
    });
    assert.equal(clearOne.status, 200);
    const body = (await clearOne.json()) as { ok: boolean; clearedFailures: number; clearedActivity: number };
    assert.equal(body.ok, true);
    assert.equal(body.clearedFailures, 1);
    assert.equal(body.clearedActivity, 1);

    const remainingRun = dbMod.listTurnActivity("w4-user", { hostId: "w4-host", limit: 20 });
    assert.ok(remainingRun.some((row) => row.turnId === "t-run"));
    assert.equal(remainingRun.some((row) => row.turnId === "t-fail"), false);
    assert.equal(dbMod.listTurnFailures("w4-user", { hostId: "w4-other-host", limit: 10 }).length, 1);
  } finally {
    server.close();
    await once(server, "close").catch(() => undefined);
  }
});

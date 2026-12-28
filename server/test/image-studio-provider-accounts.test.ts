import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "img-studio-pa-"));
process.env.CODEX_HUB_DATA = tmpRoot;
process.env.CODEX_HUB_SECRET = "img-studio-pa-test-secret-32bytes!";

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const { ensureModelGatewaySchema } = await import("../src/db/modelGatewaySchema.js");
const { SqliteModelEndpointRepository } = await import("../src/db/modelGatewayRepository.js");
const { ModelEndpointService } = await import("../src/modelGateway/service.js");
const { createRelayStation, discoverRelayModels } = await import("../src/accounts/relayStations.js");
const {
  adaptStationBaseUrlForProtocol,
  resolveImageStudioCredential,
} = await import("../src/imageStudio/credentialResolver.js");
const {
  discoverImageStudioModels,
  recommendImageStudioProtocol,
  testImageStudioProtocol,
} = await import("../src/imageStudio/protocolDiscovery.js");
const {
  generateStudioImages,
  listImageStudioItems,
  updateImageStudioSettings,
} = await import("../src/imageStudio/service.js");
const { analyzeImageStyle } = await import("../src/imageStudio/styleAnalysis.js");
const { createImageStudioRouter } = await import("../src/routes/imageStudio.js");

const TEST_MASTER_SECRET = Buffer.from("img-studio-pa-master-secret-32b!", "utf8");
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360606060000000050001a5f645400000000049454e44ae426082",
  "hex",
);
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG.toString("base64")}`;

const USER_A = "pa-user-a";
const USER_B = "pa-user-b";
dbMod.createUser({ id: USER_A, username: "pa_a", passwordHash: "hash", role: "member" });
dbMod.createUser({ id: USER_B, username: "pa_b", passwordHash: "hash", role: "member" });
const cookieA = `ch_session=${authMod.createSessionToken(USER_A)}`;

function makeApp(deps: Parameters<typeof createImageStudioRouter>[0]): express.Express {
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
  app.use("/api/image-studio", createImageStudioRouter(deps));
  return app;
}

const relayOpts = (ownerUserId: string) => ({
  dataDir: tmpRoot,
  masterSecret: TEST_MASTER_SECRET,
  ownerUserId,
});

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

test("adaptStationBaseUrlForProtocol normalizes /v1 and /v1beta cleanly", () => {
  assert.equal(adaptStationBaseUrlForProtocol("https://relay.example.com", "openai-compatible"), "https://relay.example.com/v1");
  assert.equal(adaptStationBaseUrlForProtocol("https://relay.example.com/v1/", "openai-compatible"), "https://relay.example.com/v1");
  assert.equal(adaptStationBaseUrlForProtocol("https://generativelanguage.googleapis.com", "gemini-imagen"), "https://generativelanguage.googleapis.com/v1beta");
  assert.equal(adaptStationBaseUrlForProtocol("https://generativelanguage.googleapis.com/v1beta", "gemini-generate"), "https://generativelanguage.googleapis.com/v1beta");
  assert.equal(adaptStationBaseUrlForProtocol("https://relay.example.com/v1", "gemini-generate"), "https://relay.example.com/v1beta");
});

test("mutual clearing, credential precedence, scope/owner isolation, and corrupt fail-closed", async () => {
  ensureModelGatewaySchema(dbMod.db);
  const repo = new SqliteModelEndpointRepository(dbMod.db);
  const endpointService = new ModelEndpointService({
    repository: repo,
    getMasterSecret: () => TEST_MASTER_SECRET,
  });
  const createdEp = endpointService.createEndpoint(USER_A, {
    displayName: "Legacy Endpoint",
    protocol: "openai-compatible-chat",
    baseUrl: "https://legacy.example.com/v1",
    networkClass: "public-https",
    authMode: "bearer",
    credential: "sk-legacy-endpoint-key",
    models: [{ modelId: "gpt-image-1" }],
  });

  const { station: stationA } = createRelayStation(
    {
      name: "Station A",
      baseUrl: "https://station-a.example.com",
      apiKey: "sk-station-a-secret-9999",
      scopes: ["chat", "image"],
      kind: "relay",
      adapter: "newapi",
    },
    relayOpts(USER_A),
  );
  const { station: stationNoImage } = createRelayStation(
    {
      name: "Chat Only",
      baseUrl: "https://chat-only.example.com",
      apiKey: "sk-chat-only-secret-8888",
      scopes: ["chat"],
    },
    relayOpts(USER_A),
  );
  const { station: stationB } = createRelayStation(
    {
      name: "User B Station",
      baseUrl: "https://station-b.example.com",
      apiKey: "sk-station-b-secret-7777",
      scopes: ["image"],
    },
    relayOpts(USER_B),
  );

  // Setting modelEndpointId clears providerAccountId unless both supplied.
  updateImageStudioSettings(
    USER_A,
    {
      provider: "openai-compatible",
      providerAccountId: stationA.id,
      apiKey: "sk-studio-dedicated-1111",
    },
    TEST_MASTER_SECRET,
  );
  const afterEndpoint = updateImageStudioSettings(
    USER_A,
    { provider: "openai-compatible", modelEndpointId: createdEp.id },
    TEST_MASTER_SECRET,
  );
  assert.equal(afterEndpoint.providers["openai-compatible"].modelEndpointId, createdEp.id);
  assert.equal(afterEndpoint.providers["openai-compatible"].providerAccountId, null);

  // Setting providerAccountId clears modelEndpointId.
  const afterAccount = updateImageStudioSettings(
    USER_A,
    { provider: "openai-compatible", providerAccountId: stationA.id },
    TEST_MASTER_SECRET,
  );
  assert.equal(afterAccount.providers["openai-compatible"].providerAccountId, stationA.id);
  assert.equal(afterAccount.providers["openai-compatible"].modelEndpointId, null);

  // Precedence: providerAccountId wins even when modelEndpointId + apiKeyEnc both exist.
  updateImageStudioSettings(
    USER_A,
    { provider: "openai-compatible", providerAccountId: stationA.id, modelEndpointId: createdEp.id },
    TEST_MASTER_SECRET,
  );
  let seenUrl = "";
  let seenAuth = "";
  await generateStudioImages(
    USER_A,
    { provider: "openai-compatible", prompt: "blue geometric lamp", n: 1 },
    {
      dataDir: tmpRoot,
      masterSecret: TEST_MASTER_SECRET,
      fetchImpl: (async (url, init) => {
        seenUrl = String(url);
        seenAuth = String((init?.headers as Record<string, string>)?.Authorization ?? "");
        return new Response(JSON.stringify({ data: [{ b64_json: TINY_PNG.toString("base64") }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch,
    },
  );
  assert.equal(seenUrl, "https://station-a.example.com/v1/images/generations");
  assert.equal(seenAuth, "Bearer sk-station-a-secret-9999");

  // Scope missing -> 403 scope_not_permitted.
  const storedA = dbMod.getImageStudioSettingsRow(USER_A);
  await assert.rejects(
    resolveImageStudioCredential({
      userId: USER_A,
      provider: "openai-compatible",
      apiBaseUrl: "https://fallback.example.com/v1",
      providerCfg: { ...storedA.providers["openai-compatible"], providerAccountId: stationNoImage.id },
      dataDir: tmpRoot,
      masterSecret: TEST_MASTER_SECRET,
    }),
    (err: { status?: number; code?: string }) =>
      err.status === 403 && err.code === "scope_not_permitted",
  );

  // Cross-user station -> 404 provider_account_not_found.
  await assert.rejects(
    resolveImageStudioCredential({
      userId: USER_A,
      provider: "openai-compatible",
      apiBaseUrl: "https://fallback.example.com/v1",
      providerCfg: { ...storedA.providers["openai-compatible"], providerAccountId: stationB.id },
      dataDir: tmpRoot,
      masterSecret: TEST_MASTER_SECRET,
    }),
    (err: { status?: number; code?: string }) =>
      err.status === 404 && err.code === "provider_account_not_found",
  );

  // Corrupt secret -> 500 credential_corrupt (never falls back to apiKeyEnc).
  const { station: corruptStation } = createRelayStation(
    {
      name: "Corrupt Station",
      baseUrl: "https://corrupt.example.com",
      apiKey: "sk-corrupt-secret-6666",
      scopes: ["image"],
    },
    relayOpts(USER_A),
  );
  const secretPath = path.join(tmpRoot, "provider-accounts", "relays", `${corruptStation.id}.json`);
  fs.writeFileSync(secretPath, '{"version":2,"ownerScope":"x","keyRole":"api_key","revision":1,"apiKeyEnc":"bad"}');
  await assert.rejects(
    resolveImageStudioCredential({
      userId: USER_A,
      provider: "openai-compatible",
      apiBaseUrl: "https://fallback.example.com/v1",
      providerCfg: { ...storedA.providers["openai-compatible"], providerAccountId: corruptStation.id },
      dataDir: tmpRoot,
      masterSecret: TEST_MASTER_SECRET,
    }),
    (err: { status?: number; code?: string }) =>
      err.status === 500 && err.code === "credential_corrupt",
  );
});

test("styleAnalysis fallback (b) resolves cfg.providerAccountId with image scope", async () => {
  const userStyle = "pa-user-style";
  dbMod.createUser({ id: userStyle, username: "pa_style", passwordHash: "hash", role: "member" });
  const { station } = createRelayStation(
    {
      name: "Style Relay",
      baseUrl: "https://style-relay.example.com",
      apiKey: "sk-style-relay-5555",
      scopes: ["image"],
    },
    relayOpts(userStyle),
  );
  updateImageStudioSettings(
    userStyle,
    {
      activeProvider: "openai-compatible",
      providers: {
        "openai-compatible": {
          providerAccountId: station.id,
          model: "gpt-image-1",
        },
      },
    },
    TEST_MASTER_SECRET,
  );

  let seenUrl = "";
  let seenAuth = "";
  const result = await analyzeImageStyle(
    userStyle,
    { image: { dataUrl: TINY_PNG_DATA_URL }, provider: "openai-compatible" },
    {
      database: dbMod.db,
      dataDir: tmpRoot,
      masterSecret: TEST_MASTER_SECRET,
      fetchImpl: (async (url, init) => {
        seenUrl = String(url);
        seenAuth = String((init?.headers as Record<string, string>)?.Authorization ?? "");
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    styleName: "Ink Wash",
                    summary: "Monochrome wash",
                    medium: "Ink",
                    palette: "Charcoal",
                    lighting: "Soft",
                    composition: "Minimal",
                    texture: "Rice paper",
                    stylePrompt: "monochrome ink wash on rice paper",
                    negativePrompt: "neon",
                    suggestedStylePreset: "natural",
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch,
    },
  );
  assert.equal(seenUrl, "https://style-relay.example.com/v1/chat/completions");
  assert.equal(seenAuth, "Bearer sk-style-relay-5555");
  assert.equal(result.source.kind, "image-provider");
  assert.equal(result.styleName, "Ink Wash");
});

test("Stage A discovery handles Gemini/OpenAI, cache fallback, caps at 200, and enforces security guards", async () => {
  // Deterministic pure recommendation.
  assert.equal(
    recommendImageStudioProtocol([
      { id: "imagen-3.0-generate-002", isImageModel: true, supportedGenerationMethods: ["predict"] },
    ]).protocol,
    "gemini-imagen",
  );
  assert.equal(
    recommendImageStudioProtocol(
      [
        { id: "imagen-3.0-generate-002", isImageModel: true, supportedGenerationMethods: ["predict"] },
        { id: "gemini-2.0-flash-exp-image-generation", isImageModel: true, supportedGenerationMethods: ["generateContent"] },
      ],
      "gemini-2.0-flash-exp-image-generation",
    ).protocol,
    "gemini-generate",
  );
  assert.equal(
    recommendImageStudioProtocol([{ id: "gpt-image-1", isImageModel: true }]).confidence,
    "high",
  );
  assert.equal(recommendImageStudioProtocol([{ id: "llama-3-70b", isImageModel: false }]).confidence, "low");

  // Gemini /models probe preserves supportedGenerationMethods and uses x-goog-api-key.
  let seenGeminiHeader = "";
  const gemRes = await discoverImageStudioModels(
    USER_A,
    { apiBaseUrl: "https://generativelanguage.googleapis.com/v1beta", apiKey: "gm-disc-secret" },
    {
      dataDir: tmpRoot,
      masterSecret: TEST_MASTER_SECRET,
      isDirectLoopback: true,
      fetchImpl: (async (_url, init) => {
        seenGeminiHeader = String((init?.headers as Record<string, string>)?.["x-goog-api-key"] ?? "");
        return new Response(
          JSON.stringify({
            models: [
              { name: "models/imagen-3.0-generate-002", supportedGenerationMethods: ["predict"] },
              { name: "models/gemini-2.0-flash-exp-image-generation", supportedGenerationMethods: ["generateContent"] },
              { name: "models/gemini-1.5-pro", supportedGenerationMethods: ["generateContent"] },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch,
    },
  );
  assert.equal(seenGeminiHeader, "gm-disc-secret");
  assert.equal(gemRes.ok, true);
  assert.equal(gemRes.source, "gemini");
  assert.equal(gemRes.recommendation.protocol, "gemini-generate");
  assert.equal(JSON.stringify(gemRes).includes("gm-disc-secret"), false);
  assert.deepEqual(
    gemRes.models.find((m) => m.id === "imagen-3.0-generate-002")?.supportedGenerationMethods,
    ["predict"],
  );

  // OpenAI cap at 200 models.
  const many = Array.from({ length: 240 }, (_, i) => ({ id: `model-${String(i).padStart(3, "0")}` }));
  const oaiCap = await discoverImageStudioModels(
    USER_A,
    { apiBaseUrl: "https://oai-cap.example.com/v1", apiKey: "sk-cap-secret" },
    {
      dataDir: tmpRoot,
      masterSecret: TEST_MASTER_SECRET,
      isDirectLoopback: true,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ data: many }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })) as typeof fetch,
    },
  );
  assert.equal(oaiCap.models.length, 200);
  assert.equal(oaiCap.source, "openai");

  // Does not leak stored key to a different ad-hoc origin.
  updateImageStudioSettings(
    USER_A,
    {
      provider: "openai-compatible",
      providerAccountId: null,
      modelEndpointId: null,
      apiBaseUrl: "https://trusted.example.com/v1",
      apiKey: "sk-do-not-leak-to-other-origin",
    },
    TEST_MASTER_SECRET,
  );
  let leakedAuth = "";
  await discoverImageStudioModels(
    USER_A,
    { provider: "openai-compatible", apiBaseUrl: "https://evil.example.com/v1" },
    {
      dataDir: tmpRoot,
      masterSecret: TEST_MASTER_SECRET,
      isDirectLoopback: true,
      fetchImpl: (async (_url, init) => {
        leakedAuth = String((init?.headers as Record<string, string>)?.Authorization ?? "");
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }) as typeof fetch,
    },
  );
  assert.equal(leakedAuth, "");

  // Cache fallback when station is unreachable.
  const { station: cachedStation } = createRelayStation(
    {
      name: "Cached Station",
      baseUrl: "https://cached.example.com",
      apiKey: "sk-cached-secret-4321",
      scopes: ["image"],
    },
    relayOpts(USER_A),
  );
  await discoverRelayModels(cachedStation.id, {
    ...relayOpts(USER_A),
    fetchFn: (async () =>
      new Response(JSON.stringify({ data: [{ id: "gpt-image-1" }, { id: "gpt-4o" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch,
  });
  const cacheRes = await discoverImageStudioModels(
    USER_A,
    { providerAccountId: cachedStation.id, provider: "openai-compatible" },
    {
      dataDir: tmpRoot,
      masterSecret: TEST_MASTER_SECRET,
      isDirectLoopback: true,
      fetchImpl: (async () => {
        throw new Error("connect ECONNREFUSED sk-cached-secret-4321");
      }) as typeof fetch,
    },
  );
  assert.equal(cacheRes.ok, false);
  assert.equal(cacheRes.fromCache, true);
  assert.equal(cacheRes.source, "cache");
  assert.deepEqual(cacheRes.imageModels, ["gpt-image-1"]);
  assert.equal(cacheRes.error?.includes("sk-cached-secret-4321"), false);

  // Ad-hoc loopback blocked when non-loopback request.
  await assert.rejects(
    discoverImageStudioModels(
      USER_A,
      { apiBaseUrl: "http://127.0.0.1:9999/v1" },
      { dataDir: tmpRoot, masterSecret: TEST_MASTER_SECRET, isDirectLoopback: false },
    ),
    (err: { status?: number; code?: string }) =>
      err.status === 403 && err.code === "loopback_required",
  );

  // Unsafe metadata URL and DNS rebinding blocked.
  await assert.rejects(
    discoverImageStudioModels(
      USER_A,
      { apiBaseUrl: "http://169.254.169.254/latest/meta-data" },
      { dataDir: tmpRoot, masterSecret: TEST_MASTER_SECRET, isDirectLoopback: true },
    ),
    (err: { status?: number; code?: string }) =>
      err.status === 400 && err.code === "unsafe_base_url",
  );
  await assert.rejects(
    discoverImageStudioModels(
      USER_A,
      { apiBaseUrl: "https://rebind.example.com/v1" },
      {
        dataDir: tmpRoot,
        masterSecret: TEST_MASTER_SECRET,
        isDirectLoopback: true,
        lookupFn: async () => ["169.254.169.254"],
      },
    ),
    (err: { status?: number; code?: string }) =>
      err.status === 400 && err.code === "unsafe_base_url",
  );
});

test("Stage B protocol test covers all error codes, redacts secrets, and never writes to gallery", async () => {
  const beforeCount = listImageStudioItems(USER_A).total;
  const secret = "sk-proto-test-secret-0000";

  // 1) OK discards image bytes (zero gallery writes).
  const okRes = await testImageStudioProtocol(
    USER_A,
    { provider: "openai-compatible", apiBaseUrl: "https://ok.example.com/v1", apiKey: secret, model: "gpt-image-1" },
    {
      dataDir: tmpRoot,
      masterSecret: TEST_MASTER_SECRET,
      isDirectLoopback: true,
      fetchImpl: (async (_url, init) => {
        assert.equal(init?.redirect, "error");
        return new Response(JSON.stringify({ data: [{ b64_json: TINY_PNG.toString("base64") }] }), { status: 200 });
      }) as typeof fetch,
    },
  );
  assert.equal(okRes.status, 200);
  assert.equal(okRes.result.ok, true);
  assert.equal(okRes.result.errorCode, "ok");
  assert.equal(listImageStudioItems(USER_A).total, beforeCount);

  // 2) Matrix of upstream error classifications + secret redaction.
  const cases: Array<{
    name: string;
    protocol: "openai-compatible" | "gemini-imagen" | "gemini-generate";
    model: string;
    resp: () => Response | Promise<never>;
    expectedCode: string;
    expectedSuggested?: string | null;
  }> = [
    {
      name: "empty_image_response",
      protocol: "openai-compatible",
      model: "gpt-image-1",
      resp: () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
      expectedCode: "empty_image_response",
    },
    {
      name: "auth_failed",
      protocol: "openai-compatible",
      model: "gpt-image-1",
      resp: () => new Response(`invalid api key ${secret}`, { status: 401 }),
      expectedCode: "auth_failed",
    },
    {
      name: "quota_exceeded",
      protocol: "openai-compatible",
      model: "gpt-image-1",
      resp: () => new Response(`insufficient_quota ${secret}`, { status: 429 }),
      expectedCode: "quota_exceeded",
    },
    {
      name: "rate_limited",
      protocol: "openai-compatible",
      model: "gpt-image-1",
      resp: () => new Response("slow down", { status: 429 }),
      expectedCode: "rate_limited",
    },
    {
      name: "model_not_found",
      protocol: "openai-compatible",
      model: "no-such-model",
      resp: () => new Response('{"error":"model_not_found"}', { status: 404 }),
      expectedCode: "model_not_found",
    },
    {
      name: "protocol_mismatch_gemini_generate",
      protocol: "gemini-imagen",
      model: "gemini-2.0-flash-exp-image-generation",
      resp: () => new Response("method not supported for predict, use generateContent", { status: 404 }),
      expectedCode: "protocol_mismatch",
      expectedSuggested: "gemini-generate",
    },
    {
      name: "protocol_mismatch_payload_shape",
      protocol: "openai-compatible",
      model: "custom-model",
      resp: () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "hi" }] } }] }), { status: 200 }),
      expectedCode: "protocol_mismatch",
      expectedSuggested: "gemini-generate",
    },
    {
      name: "invalid_parameters",
      protocol: "openai-compatible",
      model: "gpt-image-1",
      resp: () => new Response('{"error":"bad size"}', { status: 400 }),
      expectedCode: "invalid_parameters",
    },
    {
      name: "timeout",
      protocol: "openai-compatible",
      model: "gpt-image-1",
      resp: () => Promise.reject(Object.assign(new Error("timed out"), { name: "TimeoutError" })),
      expectedCode: "timeout",
    },
    {
      name: "network_unreachable",
      protocol: "openai-compatible",
      model: "gpt-image-1",
      resp: () => Promise.reject(new Error(`ECONNREFUSED ${secret}`)),
      expectedCode: "network_unreachable",
    },
    {
      name: "upstream_error",
      protocol: "openai-compatible",
      model: "gpt-image-1",
      resp: () => new Response(`server boom ${secret}`, { status: 502 }),
      expectedCode: "upstream_error",
    },
  ];

  for (const c of cases) {
    const out = await testImageStudioProtocol(
      USER_A,
      { provider: c.protocol, apiBaseUrl: "https://matrix.example.com/v1", apiKey: secret, model: c.model },
      {
        dataDir: tmpRoot,
        masterSecret: TEST_MASTER_SECRET,
        isDirectLoopback: true,
        fetchImpl: (async () => c.resp()) as typeof fetch,
      },
    );
    assert.equal(out.result.ok, false, c.name);
    assert.equal(out.result.errorCode, c.expectedCode, c.name);
    assert.equal(out.result.message.includes(secret), false, `${c.name} message redacted`);
    assert.equal(String(out.result.detail ?? "").includes(secret), false, `${c.name} detail redacted`);
    if (c.expectedSuggested !== undefined) {
      assert.equal(out.result.suggestedProtocol, c.expectedSuggested, c.name);
    }
  }

  // 3) Pre-flight security errors: unsafe_base_url, loopback_required, scope_not_permitted, provider_account_not_found, missing_api_key.
  const unsafe = await testImageStudioProtocol(
    USER_A,
    { provider: "openai-compatible", apiBaseUrl: "http://169.254.169.254/latest", apiKey: secret },
    { dataDir: tmpRoot, masterSecret: TEST_MASTER_SECRET, isDirectLoopback: true },
  );
  assert.equal(unsafe.status, 400);
  assert.equal(unsafe.result.errorCode, "unsafe_base_url");

  const loopback = await testImageStudioProtocol(
    USER_A,
    { provider: "openai-compatible", apiBaseUrl: "http://127.0.0.1:9999/v1" },
    { dataDir: tmpRoot, masterSecret: TEST_MASTER_SECRET, isDirectLoopback: false },
  );
  assert.equal(loopback.status, 403);
  assert.equal(loopback.result.errorCode, "loopback_required");

  const missingKey = await testImageStudioProtocol(
    USER_A,
    { provider: "openai-compatible", apiBaseUrl: "https://nokey.example.com/v1", apiKey: "" },
    {
      dataDir: tmpRoot,
      masterSecret: TEST_MASTER_SECRET,
      isDirectLoopback: true,
      fetchImpl: (async () => {
        assert.fail("must not call fetch when API key is missing");
      }) as typeof fetch,
    },
  );
  assert.equal(missingKey.status, 400);
  assert.equal(missingKey.result.errorCode, "missing_api_key");

  const { station: noImg } = createRelayStation(
    { name: "No Image", baseUrl: "https://noimg.example.com", apiKey: "sk-noimg-1111", scopes: ["chat"] },
    relayOpts(USER_A),
  );
  const scopeDenied = await testImageStudioProtocol(
    USER_A,
    { provider: "openai-compatible", providerAccountId: noImg.id },
    { dataDir: tmpRoot, masterSecret: TEST_MASTER_SECRET, isDirectLoopback: true },
  );
  assert.equal(scopeDenied.status, 403);
  assert.equal(scopeDenied.result.errorCode, "scope_not_permitted");

  const notFound = await testImageStudioProtocol(
    USER_A,
    { provider: "openai-compatible", providerAccountId: "relay-missing" },
    { dataDir: tmpRoot, masterSecret: TEST_MASTER_SECRET, isDirectLoopback: true },
  );
  assert.equal(notFound.status, 404);
  assert.equal(notFound.result.errorCode, "provider_account_not_found");

  // 4) HTTP route returns Cache-Control: no-store for both Stage A and Stage B.
  const app = makeApp({
    dataDir: tmpRoot,
    masterSecret: TEST_MASTER_SECRET,
    fetchImpl: (async (url) => {
      if (String(url).endsWith("/models")) {
        return new Response(JSON.stringify({ data: [{ id: "gpt-image-1" }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: [{ b64_json: TINY_PNG.toString("base64") }] }), { status: 200 });
    }) as typeof fetch,
  });
  const { server, url } = await listenOnEphemeralPort(() => createServer(app));
  try {
    const rA = await fetch(`${url}/api/image-studio/discover-models`, {
      method: "POST",
      headers: { cookie: cookieA, "Content-Type": "application/json" },
      body: JSON.stringify({ apiBaseUrl: "https://route.example.com/v1", apiKey: secret }),
    });
    assert.equal(rA.status, 200);
    assert.equal(rA.headers.get("cache-control"), "no-store");

    const rB = await fetch(`${url}/api/image-studio/test-protocol`, {
      method: "POST",
      headers: { cookie: cookieA, "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "openai-compatible", apiBaseUrl: "https://route.example.com/v1", apiKey: secret, model: "gpt-image-1" }),
    });
    assert.equal(rB.status, 200);
    assert.equal(rB.headers.get("cache-control"), "no-store");
    const bodyB = (await rB.json()) as { ok: boolean; errorCode: string };
    assert.equal(bodyB.ok, true);
    assert.equal(bodyB.errorCode, "ok");
  } finally {
    server.close();
    await once(server, "close").catch(() => undefined);
  }
});

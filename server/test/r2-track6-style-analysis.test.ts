import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "r2-track6-style-test-"));
process.env.CODEX_HUB_DATA = tmpRoot;

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const { coreDb } = await (async () => {
  const mod = await import("../src/db/core.js");
  return { coreDb: mod.db };
})();
const { ensureModelGatewaySchema } = await import("../src/db/modelGatewaySchema.js");
const { SqliteModelEndpointRepository } = await import("../src/db/modelGatewayRepository.js");
const { ModelEndpointService } = await import("../src/modelGateway/service.js");
const serviceMod = await import("../src/imageStudio/service.js");
const styleMod = await import("../src/imageStudio/styleAnalysis.js");
const { createImageStudioRouter } = await import("../src/routes/imageStudio.js");

const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360606060000000050001a5f645400000000049454e44ae426082",
  "hex",
);
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG.toString("base64")}`;

const SAMPLE_STYLE_JSON = {
  styleName: "Soft Editorial Gouache",
  summary: "Muted matte gouache washes with diffused window light and clean negative space.",
  medium: "Matte gouache on cold-press paper",
  palette: "Muted ochre, slate blue, warm chalk white",
  lighting: "Diffused side daylight with soft feathered shadows",
  composition: "Asymmetric rule-of-thirds framing with calm negative space",
  texture: "Subtle toothy grain and dry-brush edges",
  stylePrompt:
    "matte gouache editorial illustration, muted ochre and slate blue palette, diffused side daylight, soft feathered shadows, cold-press paper grain, dry-brush edges",
  negativePrompt: "photorealistic gloss, harsh neon, watermark, text",
  suggestedStylePreset: "natural",
};

function makeUser(id: string, username: string): void {
  dbMod.createUser({
    id,
    username,
    passwordHash: authMod.hashPassword("pw-123456"),
    role: "admin",
  });
}

function cookieApp(deps: Parameters<typeof createImageStudioRouter>[0] = {}): express.Express {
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

test.after(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* ignore cleanup timing */
  }
});

test("parseStyleAnalysisJson strips code fences, clamps fields, and rejects bad JSON", () => {
  const wrapped = `Here is the analysis:\n\`\`\`json\n${JSON.stringify({
    ...SAMPLE_STYLE_JSON,
    styleName: "A".repeat(150),
    suggestedStylePreset: "ULTRA-VIVID",
  })}\n\`\`\`\nEnjoy!`;
  const parsed = styleMod.parseStyleAnalysisJson(wrapped);
  assert.equal(parsed.styleName.length, 80);
  assert.equal(parsed.suggestedStylePreset, "");
  assert.equal(parsed.medium, SAMPLE_STYLE_JSON.medium);
  assert.equal(parsed.stylePrompt, SAMPLE_STYLE_JSON.stylePrompt);

  const synthesized = styleMod.parseStyleAnalysisJson(
    JSON.stringify({ medium: "linocut print", palette: "two-tone indigo and cream" }),
  );
  assert.equal(synthesized.styleName, "Extracted Style");
  assert.equal(synthesized.stylePrompt, "linocut print, two-tone indigo and cream");

  assert.throws(
    () => styleMod.parseStyleAnalysisJson("not json at all"),
    (err: { status?: number; code?: string }) =>
      err.status === 502 && err.code === "invalid_style_analysis",
  );
  assert.throws(
    () => styleMod.parseStyleAnalysisJson(JSON.stringify([])),
    (err: { code?: string }) => err.code === "invalid_style_analysis",
  );
  assert.throws(
    () => styleMod.parseStyleAnalysisJson(JSON.stringify({})),
    (err: { code?: string }) => err.code === "invalid_style_analysis",
  );
});

test("analyzeImageStyle validates image magic bytes, size, and missing vision config", async () => {
  const userId = "u-style-none";
  makeUser(userId, "style_none_user");

  await assert.rejects(
    styleMod.analyzeImageStyle(userId, {}),
    (err: { status?: number; code?: string }) =>
      err.status === 400 && err.code === "style_image_required",
  );

  const spoofed = `data:image/png;base64,${Buffer.from("<html>not-png</html>").toString("base64")}`;
  await assert.rejects(
    styleMod.analyzeImageStyle(userId, { image: { dataUrl: spoofed } }),
    (err: { status?: number; code?: string }) =>
      err.status === 400 && err.code === "invalid_reference_image_format",
  );

  const hugeBase64 = Buffer.alloc(4 * 1024 * 1024 + 16, 0x41).toString("base64");
  await assert.rejects(
    styleMod.analyzeImageStyle(userId, {
      image: { dataUrl: `data:image/png;base64,${hugeBase64}` },
    }),
    (err: { status?: number; code?: string }) =>
      err.status === 400 && err.code === "reference_images_too_large",
  );

  await assert.rejects(
    styleMod.analyzeImageStyle(userId, { image: { dataUrl: TINY_PNG_DATA_URL } }),
    (err: { status?: number; code?: string }) =>
      err.status === 400 && err.code === "vision_model_not_configured",
  );
});

test("analyzeImageStyle prioritizes Direct Model vision-capable models and passes image part", async () => {
  const userId = "u-style-direct";
  makeUser(userId, "style_direct_user");
  ensureModelGatewaySchema(coreDb);
  const repo = new SqliteModelEndpointRepository(coreDb);
  const endpointService = new ModelEndpointService({ repository: repo });

  const endpoint = endpointService.createEndpoint(userId, {
    displayName: "Primary Vision Hub",
    protocol: "openai-compatible-chat",
    baseUrl: "https://models.example.com/v1",
    networkClass: "public-https",
    authMode: "bearer",
    credential: "sk-direct-vision-key",
    models: [
      { modelId: "gpt-image-1", source: "manual" },
      { modelId: "custom-vision-v2", source: "manual", capabilities: { imageInput: "supported" } },
      { modelId: "gpt-4o", source: "manual" },
    ],
  });

  let seenModel = "";
  let seenImageUrl = "";
  let seenSystemText = "";
  const result = await styleMod.analyzeImageStyle(
    userId,
    { image: { dataUrl: TINY_PNG_DATA_URL }, endpointId: endpoint.id, locale: "en-US" },
    {
      database: coreDb,
      directModelAdapter: {
        async *streamChat(req) {
          seenModel = req.modelId;
          const sys = req.messages.find((m) => m.role === "system");
          seenSystemText = typeof sys?.content === "string" ? sys.content : "";
          const usr = req.messages.find((m) => m.role === "user");
          if (usr && Array.isArray(usr.content)) {
            const imgPart = usr.content.find((p) => p.type === "image");
            if (imgPart && imgPart.type === "image") seenImageUrl = imgPart.imageUrl;
          }
          yield { type: "text_delta", text: JSON.stringify(SAMPLE_STYLE_JSON) };
          yield { type: "finish", reason: "stop", usage: null };
        },
        listModels: async () => ({
          models: [],
          source: "manual_fallback",
          warningCode: null,
          observedAt: Date.now(),
        }),
      },
    },
  );

  assert.equal(seenModel, "custom-vision-v2");
  assert.equal(seenImageUrl, TINY_PNG_DATA_URL);
  assert.match(seenSystemText, /subject-agnostic/i);
  assert.equal(result.source.kind, "direct-model");
  assert.equal(result.source.endpointId, endpoint.id);
  assert.equal(result.source.model, "custom-vision-v2");
  assert.equal(result.styleName, SAMPLE_STYLE_JSON.styleName);
});

test("analyzeImageStyle falls back to Gemini and OpenAI-compatible credentials and redacts secrets", async () => {
  const userGemini = "u-style-gemini";
  makeUser(userGemini, "style_gemini_user");
  serviceMod.updateImageStudioSettings(userGemini, {
    activeProvider: "gemini-imagen",
    providers: {
      "gemini-imagen": {
        apiBaseUrl: "https://gemini.example.com/v1beta",
        model: "imagen-3.0-generate-002",
        apiKey: "gm-secret-token-7777",
      },
    },
  });

  let seenUrl = "";
  let seenHeader = "";
  let seenBody = "";
  const geminiRes = await styleMod.analyzeImageStyle(
    userGemini,
    { image: { dataUrl: TINY_PNG_DATA_URL }, provider: "gemini-imagen", locale: "zh-CN" },
    {
      database: coreDb,
      fetchImpl: (async (url, init) => {
        seenUrl = String(url);
        seenHeader = String((init?.headers as Record<string, string>)?.["x-goog-api-key"] ?? "");
        seenBody = String(init?.body ?? "");
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: `\`\`\`json\n${JSON.stringify(SAMPLE_STYLE_JSON)}\n\`\`\`` }] } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch,
    },
  );
  assert.equal(seenUrl, "https://gemini.example.com/v1beta/models/gemini-2.0-flash:generateContent");
  assert.equal(seenHeader, "gm-secret-token-7777");
  assert.ok(seenBody.includes('"inlineData"'));
  assert.equal(geminiRes.source.kind, "image-provider");
  assert.equal(geminiRes.source.provider, "gemini-imagen");
  assert.equal(geminiRes.source.model, "gemini-2.0-flash");

  // OpenAI-compatible fallback + secret redaction on upstream failure
  const userOai = "u-style-oai";
  makeUser(userOai, "style_oai_user");
  serviceMod.updateImageStudioSettings(userOai, {
    activeProvider: "openai-compatible",
    providers: {
      "openai-compatible": {
        apiBaseUrl: "https://oai.example.com/v1",
        model: "gpt-image-1",
        apiKey: "sk-oai-secret-9999",
      },
    },
  });

  const oaiRes = await styleMod.analyzeImageStyle(
    userOai,
    { image: { dataUrl: TINY_PNG_DATA_URL }, provider: "openai-compatible" },
    {
      database: coreDb,
      fetchImpl: (async (url, init) => {
        seenUrl = String(url);
        seenHeader = String((init?.headers as Record<string, string>)?.Authorization ?? "");
        seenBody = String(init?.body ?? "");
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(SAMPLE_STYLE_JSON) } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch,
    },
  );
  assert.equal(seenUrl, "https://oai.example.com/v1/chat/completions");
  assert.equal(seenHeader, "Bearer sk-oai-secret-9999");
  assert.ok(seenBody.includes('"image_url"'));
  assert.ok(seenBody.includes('"model":"gpt-4o-mini"'));
  assert.equal(oaiRes.source.model, "gpt-4o-mini");

  await assert.rejects(
    styleMod.analyzeImageStyle(
      userOai,
      { image: { dataUrl: TINY_PNG_DATA_URL }, provider: "openai-compatible" },
      {
        database: coreDb,
        fetchImpl: (async () =>
          new Response("bad token sk-oai-secret-9999 Bearer sk-oai-secret-9999", {
            status: 500,
          })) as typeof fetch,
      },
    ),
    (err: { status?: number; code?: string; message?: string }) => {
      assert.equal(err.status, 502);
      assert.equal(err.code, "vision_provider_failed");
      assert.equal(err.message?.includes("sk-oai-secret-9999"), false);
      assert.ok(err.message?.includes("[REDACTED]"));
      return true;
    },
  );
});

test("POST /api/image-studio/analyze-style route returns no-store JSON", async () => {
  const userId = "u-style-http";
  makeUser(userId, "style_http_user");
  serviceMod.updateImageStudioSettings(userId, {
    activeProvider: "openai-compatible",
    apiBaseUrl: "http://127.0.0.1:9999/v1",
    model: "qwen2.5-vl",
  });
  const cookie = `ch_session=${authMod.createSessionToken(userId)}`;
  const app = cookieApp({
    database: coreDb,
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(SAMPLE_STYLE_JSON) } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch,
  });
  const server = app.listen(0);
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/image-studio/analyze-style`, {
      method: "POST",
      headers: { cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ image: { dataUrl: TINY_PNG_DATA_URL } }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const json = (await res.json()) as { styleName: string; stylePrompt: string };
    assert.equal(json.styleName, SAMPLE_STYLE_JSON.styleName);
    assert.equal(json.stylePrompt, SAMPLE_STYLE_JSON.stylePrompt);
  } finally {
    server.close();
  }
});

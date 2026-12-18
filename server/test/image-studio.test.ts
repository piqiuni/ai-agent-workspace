import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "image-studio-test-"));
process.env.CODEX_HUB_DATA = tmpRoot;

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const cryptoMod = await import("../src/imageStudio/crypto.js");
const providersMod = await import("../src/imageStudio/providers.js");
const serviceMod = await import("../src/imageStudio/service.js");
const { createImageStudioRouter } = await import("../src/routes/imageStudio.js");

const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360606060000000050001a5f645400000000049454e44ae426082",
  "hex",
);

test.after(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* ignore cleanup timing */
  }
});

test("AES-256-GCM API key encryption round-trips, produces hints, and rejects tampering", () => {
  const secret = Buffer.from("unit-test-master-secret-32-bytes!!", "utf8");
  const encrypted = cryptoMod.encryptImageStudioApiKey("sk-live-secret-9876", secret);
  assert.ok(encrypted.startsWith("v1."));
  assert.equal(encrypted.includes("sk-live-secret-9876"), false);

  const decrypted = cryptoMod.decryptImageStudioApiKey(encrypted, secret);
  assert.equal(decrypted, "sk-live-secret-9876");
  assert.equal(cryptoMod.apiKeyHintOf("sk-live-secret-9876"), "••••9876");
  assert.equal(cryptoMod.apiKeyHintOf("abc"), "••••");

  const tampered = `${encrypted.slice(0, -2)}AA`;
  assert.throws(() => cryptoMod.decryptImageStudioApiKey(tampered, secret));

  const redacted = cryptoMod.redactSecret(
    "Bearer sk-live-secret-9876 failed for key=abc123&foo=1",
    "sk-live-secret-9876",
  );
  assert.equal(redacted.includes("sk-live-secret-9876"), false);
  assert.equal(redacted.includes("abc123"), false);
});

test("settings encrypt API key at rest, mask reads, preserve on partial update, and clear", () => {
  const userId = "u-img-settings";
  dbMod.createUser({
    id: userId,
    username: "img_settings_user",
    passwordHash: authMod.hashPassword("pw-123456"),
    role: "admin",
  });

  const defaults = serviceMod.getImageStudioSettingsPublic(userId);
  assert.equal(defaults.activeProvider, "openai-compatible");
  assert.equal(defaults.providers["openai-compatible"].apiKeyConfigured, false);
  assert.equal(defaults.providers["openai-compatible"].apiKeyHint, null);

  const saved = serviceMod.updateImageStudioSettings(userId, {
    activeProvider: "openai-compatible",
    apiBaseUrl: "https://images.example.com/v1/",
    model: "gpt-image-1",
    apiKey: "sk-studio-secret-4321",
  });
  assert.equal(saved.providers["openai-compatible"].apiBaseUrl, "https://images.example.com/v1");
  assert.equal(saved.providers["openai-compatible"].apiKeyConfigured, true);
  assert.equal(saved.providers["openai-compatible"].apiKeyHint, "••••4321");
  assert.equal(JSON.stringify(saved).includes("sk-studio-secret-4321"), false);

  const stored = dbMod.getImageStudioSettingsRow(userId);
  assert.ok(stored.providers["openai-compatible"].apiKeyEnc?.startsWith("v1."));
  assert.equal(JSON.stringify(stored).includes("sk-studio-secret-4321"), false);

  // Partial update keeps existing encrypted key intact.
  const preserved = serviceMod.updateImageStudioSettings(userId, {
    provider: "openai-compatible",
    model: "dall-e-3",
  });
  assert.equal(preserved.providers["openai-compatible"].model, "dall-e-3");
  assert.equal(preserved.providers["openai-compatible"].apiKeyConfigured, true);

  // Explicit clear wipes key.
  const cleared = serviceMod.updateImageStudioSettings(userId, {
    provider: "openai-compatible",
    clearApiKey: true,
  });
  assert.equal(cleared.providers["openai-compatible"].apiKeyConfigured, false);
  assert.equal(cleared.providers["openai-compatible"].apiKeyHint, null);
});

test("SSRF URL guard and magic-byte detector block unsafe URLs and spoofed payloads", () => {
  assert.deepEqual(providersMod.detectImageFormat(TINY_PNG), { mime: "image/png", ext: "png" });
  assert.equal(providersMod.detectImageFormat(Buffer.from("<html>not an image</html>")), null);

  // Blocks metadata/private/loopback URLs when base URL is non-loopback.
  assert.throws(() =>
    providersMod.assertSafeDownloadUrl("http://169.254.169.254/latest/meta-data/", "https://api.openai.com/v1"),
  );
  assert.throws(() =>
    providersMod.assertSafeDownloadUrl("http://10.0.0.5/secret.png", "https://api.openai.com/v1"),
  );
  assert.throws(() =>
    providersMod.assertSafeDownloadUrl("http://127.0.0.1:8080/a.png", "https://api.openai.com/v1"),
  );
  assert.throws(() =>
    providersMod.assertSafeDownloadUrl("file:///etc/passwd", "https://api.openai.com/v1"),
  );
  assert.throws(() =>
    providersMod.assertSafeDownloadUrl("http://[::1]/a.png", "https://api.openai.com/v1"),
  );

  // Allows loopback URL matching configured loopback provider base URL.
  const allowedLocal = providersMod.assertSafeDownloadUrl(
    "http://127.0.0.1:9000/generated/1.png",
    "http://127.0.0.1:9000/v1",
  );
  assert.equal(allowedLocal.hostname, "127.0.0.1");

  // Allows public HTTPS CDN URL.
  const allowedPublic = providersMod.assertSafeDownloadUrl(
    "https://cdn.example.com/images/out.png",
    "https://api.openai.com/v1",
  );
  assert.equal(allowedPublic.hostname, "cdn.example.com");
});

test("providers send expected OpenAI-compatible, Gemini Imagen, and Gemini generateContent payloads", async () => {
  const userId = "u-img-providers";
  dbMod.createUser({
    id: userId,
    username: "img_providers_user",
    passwordHash: authMod.hashPassword("pw-123456"),
    role: "admin",
  });

  serviceMod.updateImageStudioSettings(userId, {
    providers: {
      "openai-compatible": {
        apiBaseUrl: "https://oai.example.com/v1",
        model: "gpt-image-1",
        apiKey: "sk-oai-key",
      },
      "gemini-imagen": {
        apiBaseUrl: "https://gemini.example.com/v1beta",
        model: "imagen-3.0-generate-002",
        apiKey: "gm-imagen-key",
      },
      "gemini-generate": {
        apiBaseUrl: "https://gemini.example.com/v1beta",
        model: "gemini-2.0-flash-exp-image-generation",
        apiKey: "gm-gen-key",
      },
    },
  });

  // 1) OpenAI-compatible b64_json
  let seenUrl = "";
  let seenAuth = "";
  let seenBody: Record<string, unknown> = {};
  const oaiRes = await serviceMod.generateStudioImages(
    userId,
    {
      provider: "openai-compatible",
      prompt: "isometric blueprint of a bridge",
      negativePrompt: "watermark",
      size: "1024x1024",
      quality: "hd",
      style: "vivid",
      n: 1,
      seed: 42,
      steps: 20,
      guidanceScale: 7.5,
      extraParams: { background: "transparent" },
    },
    {
      fetchImpl: (async (url, init) => {
        seenUrl = String(url);
        seenAuth = String((init?.headers as Record<string, string>)?.Authorization ?? "");
        seenBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({ data: [{ b64_json: TINY_PNG.toString("base64"), revised_prompt: "Bridge" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch,
    },
  );
  assert.equal(seenUrl, "https://oai.example.com/v1/images/generations");
  assert.equal(seenAuth, "Bearer sk-oai-key");
  assert.equal(seenBody.seed, 42);
  assert.equal(seenBody.steps, 20);
  assert.equal(seenBody.guidance_scale, 7.5);
  assert.equal(seenBody.background, "transparent");
  assert.equal(oaiRes.items.length, 1);
  assert.equal(oaiRes.items[0]!.mime, "image/png");
  assert.ok(oaiRes.items[0]!.url.startsWith("/api/image-studio/items/"));

  // 2) Gemini Imagen :predict
  let imagenHeader = "";
  const imagenRes = await serviceMod.generateStudioImages(
    userId,
    { provider: "gemini-imagen", prompt: "neon harbor", aspectRatio: "16:9", n: 1 },
    {
      fetchImpl: (async (url, init) => {
        seenUrl = String(url);
        imagenHeader = String((init?.headers as Record<string, string>)?.["x-goog-api-key"] ?? "");
        return new Response(
          JSON.stringify({ predictions: [{ bytesBase64Encoded: TINY_PNG.toString("base64") }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch,
    },
  );
  assert.ok(seenUrl.endsWith("/models/imagen-3.0-generate-002:predict"));
  assert.equal(imagenHeader, "gm-imagen-key");
  assert.equal(imagenRes.items.length, 1);

  // 3) Gemini generateContent
  const genRes = await serviceMod.generateStudioImages(
    userId,
    { provider: "gemini-generate", prompt: "minimalist logo", n: 1 },
    {
      fetchImpl: (async (url) => {
        seenUrl = String(url);
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { text: "Generated icon" },
                    { inlineData: { mimeType: "image/png", data: TINY_PNG.toString("base64") } },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch,
    },
  );
  assert.ok(seenUrl.endsWith("/models/gemini-2.0-flash-exp-image-generation:generateContent"));
  assert.equal(genRes.items[0]!.revisedPrompt, "Generated icon");
});

test("HTTP routes enforce cross-user 404 isolation, safe file streaming, and delete removes file", async () => {
  const userA = "u-img-http-a";
  const userB = "u-img-http-b";
  dbMod.createUser({
    id: userA,
    username: "img_http_a",
    passwordHash: authMod.hashPassword("pw-123456"),
    role: "admin",
  });
  dbMod.createUser({
    id: userB,
    username: "img_http_b",
    passwordHash: authMod.hashPassword("pw-123456"),
    role: "member",
  });

  serviceMod.updateImageStudioSettings(userA, {
    apiBaseUrl: "http://127.0.0.1:9999/v1",
    model: "local-sd",
  });
  const gen = await serviceMod.generateStudioImages(
    userA,
    { prompt: "calm cyan waves" },
    {
      fetchImpl: (async () =>
        new Response(JSON.stringify({ data: [{ b64_json: TINY_PNG.toString("base64") }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })) as typeof fetch,
    },
  );
  const item = gen.items[0]!;
  const resolvedBefore = serviceMod.resolveImageStudioFile(userA, item.id);
  assert.ok(resolvedBefore && fs.existsSync(resolvedBefore.absolutePath));

  const cookieA = `ch_session=${authMod.createSessionToken(userA)}`;
  const cookieB = `ch_session=${authMod.createSessionToken(userB)}`;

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
  app.use(express.json());
  app.use("/api/image-studio", createImageStudioRouter());

  const server = app.listen(0);
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    // User B cannot read or delete User A's image.
    const crossRead = await fetch(`http://127.0.0.1:${port}/api/image-studio/items/${item.id}/file`, {
      headers: { cookie: cookieB },
    });
    assert.equal(crossRead.status, 404);

    const crossDelete = await fetch(`http://127.0.0.1:${port}/api/image-studio/items/${item.id}`, {
      method: "DELETE",
      headers: { cookie: cookieB },
    });
    assert.equal(crossDelete.status, 404);

    // User A can stream with download=1 + nosniff.
    const downloadRes = await fetch(
      `http://127.0.0.1:${port}/api/image-studio/items/${item.id}/file?download=1`,
      { headers: { cookie: cookieA } },
    );
    assert.equal(downloadRes.status, 200);
    assert.equal(downloadRes.headers.get("x-content-type-options"), "nosniff");
    assert.match(String(downloadRes.headers.get("content-disposition") ?? ""), /^attachment;/);
    const bytes = Buffer.from(await downloadRes.arrayBuffer());
    assert.deepEqual(bytes, TINY_PNG);

    // Search works.
    const listRes = await fetch(`http://127.0.0.1:${port}/api/image-studio/items?search=cyan`, {
      headers: { cookie: cookieA },
    });
    const listJson = (await listRes.json()) as { total: number; items: Array<{ id: string }> };
    assert.equal(listJson.total, 1);
    assert.equal(listJson.items[0]!.id, item.id);

    // Delete removes both DB row and file on disk.
    const delRes = await fetch(`http://127.0.0.1:${port}/api/image-studio/items/${item.id}`, {
      method: "DELETE",
      headers: { cookie: cookieA },
    });
    assert.equal(delRes.status, 200);
    assert.equal(fs.existsSync(resolvedBefore!.absolutePath), false);
    assert.equal(serviceMod.resolveImageStudioFile(userA, item.id), null);
  } finally {
    server.close();
  }
});

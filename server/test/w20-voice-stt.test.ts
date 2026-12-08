import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "w20-voice-stt-test-"));
process.env.CODEX_HUB_DATA = tmpRoot;

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const voiceMod = await import("../src/voiceStt.js");
const { voiceRouter, voiceSettingsRouter } = await import("../src/routes/voiceStt.js");

test.after(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* ignore cleanup timing */
  }
});

test("voice settings default to enabled=false, mask apiKey, and fail closed on /transcribe", async () => {
  const userId = "u-voice-1";
  dbMod.createUser({
    id: userId,
    username: "voice_user_1",
    passwordHash: authMod.hashPassword("pw-123456"),
    role: "admin",
  });

  const defaults = voiceMod.getUserVoiceSettingsPublic(userId);
  assert.equal(defaults.enabled, false);
  assert.equal(defaults.backend, "api");
  assert.equal(defaults.apiKeyConfigured, false);

  await assert.rejects(
    () =>
      voiceMod.transcribeVoiceAudio(userId, {
        audioBase64: Buffer.from("fake-audio").toString("base64"),
      }),
    (err: unknown) => (err as { status?: number; code?: string }).status === 409 && (err as { code?: string }).code === "voice_disabled",
  );

  const saved = voiceMod.setUserVoiceSettings(userId, {
    enabled: true,
    backend: "api",
    apiBaseUrl: "https://stt.example.com/v1/",
    apiKey: "sk-secret-voice-key",
  });
  assert.equal(saved.enabled, true);
  assert.equal(saved.apiBaseUrl, "https://stt.example.com/v1");
  assert.equal(saved.apiKeyConfigured, true);
  assert.equal("apiKey" in saved, false);

  // Updating another field preserves existing stored apiKey
  const savedKeepKey = voiceMod.setUserVoiceSettings(userId, { language: "zh" });
  assert.equal(savedKeepKey.apiKeyConfigured, true);
  assert.equal(voiceMod.getUserVoiceSettingsStored(userId).apiKey, "sk-secret-voice-key");

  // Explicit clear removes apiKey
  const cleared = voiceMod.setUserVoiceSettings(userId, { clearApiKey: true });
  assert.equal(cleared.apiKeyConfigured, false);
});

test("transcribeVoiceAudio dispatches API multipart request and safe local CLI without downloads", async () => {
  const userId = "u-voice-2";
  dbMod.createUser({
    id: userId,
    username: "voice_user_2",
    passwordHash: authMod.hashPassword("pw-123456"),
    role: "admin",
  });

  voiceMod.setUserVoiceSettings(userId, {
    enabled: true,
    backend: "api",
    apiBaseUrl: "https://api.openai.com/v1",
    apiModel: "whisper-1",
    apiKey: "sk-test-token",
    language: "zh",
  });

  let capturedUrl = "";
  let capturedAuth = "";
  const apiResult = await voiceMod.transcribeVoiceAudio(
    userId,
    {
      audioBase64: Buffer.from("RIFFDATA").toString("base64"),
      mimeType: "audio/wav",
    },
    {
      fetchImpl: async (url, init) => {
        capturedUrl = String(url);
        capturedAuth = String((init?.headers as Record<string, string>)?.Authorization ?? "");
        return new Response(JSON.stringify({ text: "你好 Sovrel" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    },
  );
  assert.equal(capturedUrl, "https://api.openai.com/v1/audio/transcriptions");
  assert.equal(capturedAuth, "Bearer sk-test-token");
  assert.equal(apiResult.text, "你好 Sovrel");
  assert.equal(apiResult.backend, "api");

  // Read-only probe detects fake binary + model cleanly with zero downloads
  const binDir = path.join(tmpRoot, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const cliFile = path.join(binDir, process.platform === "win32" ? "whisper-cli.exe" : "whisper-cli");
  const modelFile = path.join(tmpRoot, "ggml-base.bin");
  fs.writeFileSync(cliFile, "stub-bin");
  fs.writeFileSync(modelFile, "stub-model");

  const probe = voiceMod.probeLocalVoiceCli({
    localCliPath: cliFile,
    localModelPath: modelFile,
    envPath: binDir,
  });
  assert.equal(probe.detectedCliPath, cliFile);
  assert.equal(probe.modelExists, true);
  assert.equal(probe.canRunOffline, true);
  assert.equal(probe.autoDownloadDisabled, true);

  voiceMod.setUserVoiceSettings(userId, {
    enabled: true,
    backend: "local-cli",
    localCliPath: cliFile,
    localModelPath: modelFile,
    localExtraArgs: '--threads "4"',
  });

  let invokedFile = "";
  let invokedArgs: string[] = [];
  const cliResult = await voiceMod.transcribeVoiceAudio(
    userId,
    { audioBase64: Buffer.from("PCM").toString("base64"), mimeType: "audio/webm" },
    {
      execFileFn: async (file, args) => {
        invokedFile = file;
        invokedArgs = args;
        return { stdout: "Local transcript result", stderr: "" };
      },
    },
  );
  assert.equal(invokedFile, cliFile);
  assert.ok(invokedArgs.includes("--threads"));
  assert.ok(invokedArgs.includes("4"));
  assert.equal(cliResult.text, "Local transcript result");

  assert.throws(() => voiceMod.parseLocalExtraArgs("--threads 4; rm -rf /"), /metacharacters/);
});

test("HTTP /api/settings/voice and /api/voice endpoints enforce auth and opt-in lock", async () => {
  const userId = "u-voice-http";
  dbMod.createUser({
    id: userId,
    username: "voice_http",
    passwordHash: authMod.hashPassword("pw-123456"),
    role: "admin",
  });
  const cookie = `ch_session=${authMod.createSessionToken(userId)}`;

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
  app.use("/api/settings", voiceSettingsRouter);
  app.use("/api/voice", voiceRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}/api`;
  try {
    const getRes = await fetch(`${baseUrl}/settings/voice`, { headers: { cookie } });
    assert.equal(getRes.status, 200);
    const getJson = (await getRes.json()) as { settings: { enabled: boolean } };
    assert.equal(getJson.settings.enabled, false);

    const blockedRes = await fetch(`${baseUrl}/voice/transcribe`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ audioBase64: Buffer.from("abc").toString("base64") }),
    });
    assert.equal(blockedRes.status, 409);

    const probeRes = await fetch(`${baseUrl}/voice/probe`, { headers: { cookie } });
    assert.equal(probeRes.status, 200);
    const probeJson = (await probeRes.json()) as { probe: { autoDownloadDisabled: boolean } };
    assert.equal(probeJson.probe.autoDownloadDisabled, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

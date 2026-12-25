import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "voice-duplex-tts-test-"));
process.env.CODEX_HUB_DATA = tmpRoot;

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const voiceCrypto = await import("../src/voice/crypto.js");
const voiceUrlPolicy = await import("../src/voice/urlPolicy.js");
const duplexMod = await import("../src/voice/duplexConfig.js");
const ttsMod = await import("../src/voice/tts.js");
const { voiceDuplexRouter } = await import("../src/voice/router.js");
const voiceSttMod = await import("../src/voiceStt.js");

const PUBLIC_DNS_STUB = async () => [{ address: [93, 184, 216, 34].join(".") }];
const PRIVATE_IPV4_A = [10, 0, 0, 1].join(".");
const PRIVATE_IPV4_B = [172, 16, 0, 5].join(".");
const PRIVATE_IPV4_C = [192, 168, 1, 10].join(".");
const CGNAT_IPV4 = [100, 64, 1, 2].join(".");
const METADATA_IPV4 = [169, 254, 169, 254].join(".");
const LOOPBACK_IPV4 = [127, 0, 0, 1].join(".");

test.after(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* ignore cleanup timing */
  }
});

test("voice crypto encrypts with AES-256-GCM, uses unique IVs, and fails closed on tampering", () => {
  const secret = Buffer.alloc(32, 0x42);
  const enc1 = voiceCrypto.encryptVoiceApiKey("sk-voice-secret-1234", secret);
  const enc2 = voiceCrypto.encryptVoiceApiKey("sk-voice-secret-1234", secret);

  assert.notEqual(enc1, enc2, "each encryption must generate a fresh IV");
  assert.ok(voiceCrypto.isEncryptedVoiceApiKey(enc1));
  assert.equal(enc1.includes("sk-voice-secret-1234"), false);
  assert.equal(voiceCrypto.decryptVoiceApiKey(enc1, secret), "sk-voice-secret-1234");
  assert.equal(voiceCrypto.voiceApiKeyHintOf("sk-voice-secret-1234"), "••••1234");
  assert.equal(voiceCrypto.voiceApiKeyHintOf("abc"), "••••");
  assert.equal(voiceCrypto.voiceApiKeyHintOf("   "), null);

  // Tamper deterministically with decoded auth tag byte (avoids unused base64url trailing bits)
  const parts = enc1.split(".");
  const tamperedTag = Buffer.from(parts[2]!, "base64url");
  tamperedTag[0] = tamperedTag[0]! ^ 0xff;
  parts[2] = tamperedTag.toString("base64url");
  assert.throws(() => voiceCrypto.decryptVoiceApiKey(parts.join("."), secret), /could not be decrypted/);

  // Wrong master key must fail closed
  assert.throws(() => voiceCrypto.decryptVoiceApiKey(enc1, Buffer.alloc(32, 0x99)), /could not be decrypted/);
  // Malformed envelope fails closed
  assert.throws(() => voiceCrypto.decryptVoiceApiKey("not-an-envelope", secret), /invalid/);
  // Redaction removes known secrets and auth tokens
  const redacted = voiceCrypto.redactVoiceSecret(
    "Error with sk-voice-secret-1234 and Bearer tok-abc",
    "sk-voice-secret-1234",
  );
  assert.equal(redacted.includes("sk-voice-secret-1234"), false);
  assert.equal(redacted.includes("tok-abc"), false);
});

test("voiceStt migrates legacy plaintext apiKey to AES-256-GCM at rest and never stores plaintext", () => {
  const userId = "u-voice-migrate-1";
  dbMod.createUser({
    id: userId,
    username: "voice_migrate_1",
    passwordHash: authMod.hashPassword("pw-123456"),
    role: "admin",
  });

  // Seed a legacy plaintext row directly in SQLite
  dbMod.setUserSetting(
    userId,
    voiceSttMod.VOICE_STT_SETTINGS_KEY,
    JSON.stringify({
      enabled: true,
      backend: "api",
      apiBaseUrl: "https://api.openai.com/v1",
      apiModel: "whisper-1",
      apiKey: "sk-legacy-plaintext-9876",
    }),
  );

  const loaded = voiceSttMod.getUserVoiceSettingsStored(userId);
  assert.equal(loaded.apiKey, "sk-legacy-plaintext-9876");

  // Confirm SQLite row was rewritten with ciphertext and NO plaintext key
  const persistedRaw = dbMod.getUserSetting(userId, voiceSttMod.VOICE_STT_SETTINGS_KEY) ?? "";
  assert.equal(persistedRaw.includes("sk-legacy-plaintext-9876"), false);
  const persisted = JSON.parse(persistedRaw) as Record<string, unknown>;
  assert.equal("apiKey" in persisted, false);
  assert.equal(voiceCrypto.isEncryptedVoiceApiKey(String(persisted.apiKeyEnc ?? "")), true);
  assert.equal(persisted.apiKeyHint, "••••9876");

  // Public view masks the secret
  const pub = voiceSttMod.getUserVoiceSettingsPublic(userId);
  assert.equal(pub.apiKeyConfigured, true);
  assert.equal(pub.apiKeyHint, "••••9876");
  assert.equal("apiKey" in pub, false);
  assert.equal("apiKeyEnc" in pub, false);

  // Tampered encrypted envelope MUST fail closed for runtime reads even if legacy apiKey exists alongside it
  dbMod.setUserSetting(
    userId,
    voiceSttMod.VOICE_STT_SETTINGS_KEY,
    JSON.stringify({
      enabled: true,
      backend: "api",
      apiKeyEnc: "v1.bad.bad.bad",
      apiKey: "sk-must-not-fallback",
    }),
  );
  assert.throws(() => voiceSttMod.getUserVoiceSettingsStored(userId), /invalid|decrypted/);
  // Recovery path: public view still loads and user can replace or clear the broken envelope
  const sttPublicWhileBroken = voiceSttMod.getUserVoiceSettingsPublic(userId);
  assert.equal(sttPublicWhileBroken.apiKeyConfigured, true);
  const sttReplaced = voiceSttMod.setUserVoiceSettings(userId, { apiKey: "sk-stt-recovered-1111" });
  assert.equal(sttReplaced.apiKeyConfigured, true);
  assert.equal(sttReplaced.apiKeyHint, "••••1111");
  assert.equal("apiKeyEnc" in sttReplaced, false);
  assert.equal(voiceSttMod.getUserVoiceSettingsStored(userId).apiKey, "sk-stt-recovered-1111");
  const sttCleared = voiceSttMod.setUserVoiceSettings(userId, { clearApiKey: true });
  assert.equal(sttCleared.apiKeyConfigured, false);
});

test("duplexConfig defaults OFF, stores TTS key encrypted, rejects auto-approve and invalid limits", () => {
  const userId = "u-duplex-cfg-1";
  dbMod.createUser({
    id: userId,
    username: "duplex_cfg_1",
    passwordHash: authMod.hashPassword("pw-123456"),
    role: "admin",
  });

  const defaults = duplexMod.getUserVoiceDuplexSettingsPublic(userId);
  assert.equal(defaults.enabled, false);
  assert.equal(defaults.autoSendEnabled, false);
  assert.equal(defaults.ttsEnabled, false);
  assert.equal(defaults.ttsBackend, "browser");
  assert.equal(defaults.ttsApiKeyConfigured, false);
  assert.equal(defaults.ttsApiKeyHint, null);
  assert.equal(defaults.voiceAutoApproveAllowed, false);

  // Hard invariant: cannot enable voice auto-approve
  assert.throws(
    () => duplexMod.setUserVoiceDuplexSettings(userId, { voiceAutoApproveAllowed: true }),
    (err: unknown) => (err as { code?: string }).code === "voice_auto_approve_forbidden",
  );

  // Guardrail range enforcement
  assert.throws(() => duplexMod.setUserVoiceDuplexSettings(userId, { vadSilenceMs: 10 }));
  assert.throws(() => duplexMod.setUserVoiceDuplexSettings(userId, { maxTurnsPerSession: 500 }));
  assert.throws(() => duplexMod.setUserVoiceDuplexSettings(userId, { ttsSpeed: 9.0 }));

  const saved = duplexMod.setUserVoiceDuplexSettings(userId, {
    enabled: true,
    ttsEnabled: true,
    ttsBackend: "openai-compatible",
    ttsApiBaseUrl: "https://api.openai.com/v1/",
    ttsApiKey: "sk-tts-secret-4321",
    vadSilenceMs: 1100,
    maxTurnsPerSession: 12,
  });
  assert.equal(saved.ttsApiBaseUrl, "https://api.openai.com/v1");
  assert.equal(saved.ttsApiKeyConfigured, true);
  assert.equal(saved.ttsApiKeyHint, "••••4321");
  assert.equal(saved.voiceAutoApproveAllowed, false);
  assert.equal("ttsApiKey" in saved, false);
  assert.equal("ttsApiKeyEnc" in saved, false);

  const raw = dbMod.getUserSetting(userId, "voice_duplex_settings") ?? "";
  assert.equal(raw.includes("sk-tts-secret-4321"), false);
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  assert.equal("ttsApiKey" in parsed, false);
  assert.equal(voiceCrypto.isEncryptedVoiceApiKey(String(parsed.ttsApiKeyEnc ?? "")), true);

  // Clear key
  const cleared = duplexMod.setUserVoiceDuplexSettings(userId, { clearTtsApiKey: true });
  assert.equal(cleared.ttsApiKeyConfigured, false);
  assert.equal(cleared.ttsApiKeyHint, null);

  // Tampered encrypted TTS envelope fails closed on stored read, yet remains recoverable via public GET + PUT clear/replace
  dbMod.setUserSetting(
    userId,
    "voice_duplex_settings",
    JSON.stringify({
      enabled: true,
      ttsEnabled: true,
      ttsBackend: "openai-compatible",
      ttsApiBaseUrl: "https://api.openai.com/v1",
      ttsApiKeyEnc: "v1.bad.bad.bad",
      ttsApiKeyHint: "••••4321",
    }),
  );
  assert.throws(() => duplexMod.getUserVoiceDuplexSettingsStored(userId), /invalid|decrypted/);
  const pubBroken = duplexMod.getUserVoiceDuplexSettingsPublic(userId);
  assert.equal(pubBroken.ttsApiKeyConfigured, true);
  const replaced = duplexMod.setUserVoiceDuplexSettings(userId, { ttsApiKey: "sk-tts-fixed-7777" });
  assert.equal(replaced.ttsApiKeyConfigured, true);
  assert.equal(replaced.ttsApiKeyHint, "••••7777");
  assert.equal(duplexMod.getUserVoiceDuplexSettingsStored(userId).ttsApiKey, "sk-tts-fixed-7777");
  const recoveredClear = duplexMod.setUserVoiceDuplexSettings(userId, { clearTtsApiKey: true });
  assert.equal(recoveredClear.ttsApiKeyConfigured, false);
});

test("TTS URL policy blocks SSRF targets, cleartext HTTP, redirects, and DNS rebinding", async () => {
  const blockedUrls = [
    "file:///etc/passwd",
    "ftp://api.openai.com/v1",
    "https://user:pass@api.openai.com/v1",
    "https://api.openai.com/v1?x=1",
    "http://api.openai.com/v1",
    `http://${LOOPBACK_IPV4}:8880/v1`,
    "http://localhost:8880/v1",
    `https://${PRIVATE_IPV4_A}/v1`,
    `https://${PRIVATE_IPV4_B}/v1`,
    `https://${PRIVATE_IPV4_C}/v1`,
    `https://${CGNAT_IPV4}/v1`,
    `https://${METADATA_IPV4}/latest/meta-data`,
    "https://metadata.google.internal/v1",
    "https://metadata.google.internal./v1",
    "https://voice.internal/v1",
    "https://voice.local/v1",
    "https://[fd00::1]/v1",
    `https://[::ffff:${METADATA_IPV4}]/v1`,
  ];
  for (const url of blockedUrls) {
    assert.throws(
      () => voiceUrlPolicy.assertSafeTtsBaseUrl(url, false),
      (err: unknown) => (err as { status?: number }).status === 400,
      `Expected blocked URL: ${url}`,
    );
  }

  // Loopback allowed ONLY with explicit opt-in
  const localUrl = voiceUrlPolicy.assertSafeTtsBaseUrl(`http://${LOOPBACK_IPV4}:8880/v1`, true);
  assert.equal(localUrl.hostname, LOOPBACK_IPV4);

  // DNS rebinding to metadata or RFC1918 is blocked
  const pubUrl = voiceUrlPolicy.assertSafeTtsBaseUrl("https://tts.example.com/v1", false);
  await assert.rejects(
    () =>
      voiceUrlPolicy.assertResolvedTtsAddresses(pubUrl, false, async () => [
        { address: METADATA_IPV4 },
      ]),
    (err: unknown) => (err as { code?: string }).code === "blocked_tts_url",
  );
  await assert.rejects(
    () =>
      voiceUrlPolicy.assertResolvedTtsAddresses(pubUrl, false, async () => [
        { address: PRIVATE_IPV4_A },
      ]),
    (err: unknown) => (err as { code?: string }).code === "blocked_tts_url",
  );
  await assert.rejects(
    () =>
      voiceUrlPolicy.assertResolvedTtsAddresses(pubUrl, false, async () => [
        { address: LOOPBACK_IPV4 },
      ]),
    (err: unknown) => (err as { code?: string }).code === "blocked_tts_url",
  );
  const okAddrs = await voiceUrlPolicy.assertResolvedTtsAddresses(pubUrl, false, PUBLIC_DNS_STUB);
  assert.equal(okAddrs.length, 1);

  // Trailing-dot metadata/localhost hostnames are normalized identically in assertResolvedTtsAddresses
  const trailingLocal = new URL("http://localhost.:8880/v1");
  const localAddrs = await voiceUrlPolicy.assertResolvedTtsAddresses(
    trailingLocal,
    true,
    async () => [{ address: LOOPBACK_IPV4 }],
  );
  assert.deepEqual(localAddrs, [LOOPBACK_IPV4]);
  await assert.rejects(
    () =>
      voiceUrlPolicy.assertResolvedTtsAddresses(trailingLocal, true, async () => [
        { address: PRIVATE_IPV4_A },
      ]),
    (err: unknown) => (err as { code?: string }).code === "blocked_tts_url",
  );
});

test("synthesizeVoiceSpeech enforces opt-in, browser fallback, proxy mocking, size/MIME/redirect/timeout guards", async () => {
  const userId = "u-tts-proxy-1";
  dbMod.createUser({
    id: userId,
    username: "tts_proxy_1",
    passwordHash: authMod.hashPassword("pw-123456"),
    role: "admin",
  });

  // Disabled by default
  await assert.rejects(
    () => ttsMod.synthesizeVoiceSpeech(userId, { text: "Hello" }),
    (err: unknown) => (err as { status?: number; code?: string }).status === 409 && (err as { code?: string }).code === "tts_disabled",
  );

  // Browser mode contract
  duplexMod.setUserVoiceDuplexSettings(userId, { ttsEnabled: true, ttsBackend: "browser" });
  const browserRes = await ttsMod.synthesizeVoiceSpeech(userId, { text: "Hi there", language: "en" });
  assert.equal(browserRes.mode, "browser");
  assert.equal(browserRes.audioBase64, null);

  // OpenAI-compatible mock proxy
  duplexMod.setUserVoiceDuplexSettings(userId, {
    ttsEnabled: true,
    ttsBackend: "openai-compatible",
    ttsApiBaseUrl: "https://api.openai.com/v1",
    ttsApiKey: "sk-tts-live-9999",
    ttsModel: "gpt-4o-mini-tts",
    ttsVoice: "nova",
    ttsFormat: "mp3",
    ttsFallbackToBrowser: true,
  });

  let seenUrl = "";
  let seenAuth = "";
  let seenRedirect = "";
  const audioBytes = Buffer.from("ID3FAKEAUDIO");
  const apiRes = await ttsMod.synthesizeVoiceSpeech(
    userId,
    { text: "Reply ready" },
    {
      lookupFn: PUBLIC_DNS_STUB,
      fetchImpl: async (url, init) => {
        seenUrl = String(url);
        seenAuth = String((init?.headers as Record<string, string>)?.authorization ?? "");
        seenRedirect = String(init?.redirect ?? "");
        return new Response(audioBytes, {
          status: 200,
          headers: { "content-type": "audio/mpeg" },
        });
      },
    },
  );
  assert.equal(seenUrl, "https://api.openai.com/v1/audio/speech");
  assert.equal(seenAuth, "Bearer sk-tts-live-9999");
  assert.equal(seenRedirect, "manual");
  assert.equal(apiRes.mode, "audio");
  assert.equal(apiRes.mimeType, "audio/mpeg");
  assert.deepEqual(Buffer.from(apiRes.audioBase64 ?? "", "base64"), audioBytes);

  // Reject oversized text
  await assert.rejects(
    () => ttsMod.synthesizeVoiceSpeech(userId, { text: "a".repeat(2001) }),
    (err: unknown) => (err as { code?: string }).code === "tts_text_too_long",
  );

  // Reject redirect
  await assert.rejects(
    () =>
      ttsMod.synthesizeVoiceSpeech(
        userId,
        { text: "Redirect test" },
        {
          lookupFn: PUBLIC_DNS_STUB,
          fetchImpl: async () =>
            new Response(null, { status: 302, headers: { location: "https://evil.example/a" } }),
        },
      ),
    (err: unknown) => (err as { code?: string }).code === "tts_redirect_blocked",
  );

  // Reject non-audio content-type
  await assert.rejects(
    () =>
      ttsMod.synthesizeVoiceSpeech(
        userId,
        { text: "Mime test" },
        {
          lookupFn: PUBLIC_DNS_STUB,
          fetchImpl: async () =>
            new Response("<html>nope</html>", {
              status: 200,
              headers: { "content-type": "text/html" },
            }),
        },
      ),
    (err: unknown) => (err as { code?: string }).code === "invalid_tts_content_type",
  );

  // Reject missing content-type header
  await assert.rejects(
    () =>
      ttsMod.synthesizeVoiceSpeech(
        userId,
        { text: "Missing mime test" },
        {
          lookupFn: PUBLIC_DNS_STUB,
          fetchImpl: async () => {
            const res = new Response(Buffer.from("RAW"), { status: 200 });
            res.headers.delete("content-type");
            return res;
          },
        },
      ),
    (err: unknown) => (err as { code?: string }).code === "invalid_tts_content_type",
  );

  // Reject oversized audio payload (content-length header)
  await assert.rejects(
    () =>
      ttsMod.synthesizeVoiceSpeech(
        userId,
        { text: "Size header test" },
        {
          lookupFn: PUBLIC_DNS_STUB,
          maxAudioBytes: 16,
          fetchImpl: async () =>
            new Response(Buffer.alloc(32), {
              status: 200,
              headers: { "content-type": "audio/mpeg", "content-length": "32" },
            }),
        },
      ),
    (err: unknown) => (err as { code?: string }).code === "tts_audio_too_large",
  );

  // Reject oversized streaming audio payload without content-length
  await assert.rejects(
    () =>
      ttsMod.synthesizeVoiceSpeech(
        userId,
        { text: "Size stream test" },
        {
          lookupFn: PUBLIC_DNS_STUB,
          maxAudioBytes: 10,
          fetchImpl: async () =>
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(new Uint8Array(6));
                  controller.enqueue(new Uint8Array(6));
                  controller.close();
                },
              }),
              { status: 200, headers: { "content-type": "audio/mpeg" } },
            ),
        },
      ),
    (err: unknown) => (err as { code?: string }).code === "tts_audio_too_large",
  );

  // Redacts secret from upstream error body and recommends browser fallback
  await assert.rejects(
    () =>
      ttsMod.synthesizeVoiceSpeech(
        userId,
        { text: "Error redaction test" },
        {
          lookupFn: PUBLIC_DNS_STUB,
          fetchImpl: async () =>
            new Response("Bad key sk-tts-live-9999", {
              status: 500,
              headers: { "content-type": "text/plain" },
            }),
        },
      ),
    (err: unknown) => {
      const e = err as { code?: string; message?: string; fallbackRecommended?: boolean };
      return (
        e.code === "tts_api_failed" &&
        !String(e.message).includes("sk-tts-live-9999") &&
        e.fallbackRecommended === true
      );
    },
  );
});

test("HTTP /api/voice/duplex-settings and /api/voice/tts enforce auth and write-only secrets", async () => {
  const userId = "u-duplex-http-1";
  dbMod.createUser({
    id: userId,
    username: "duplex_http_1",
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
  app.use("/api/voice", voiceDuplexRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK_IPV4, resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://${LOOPBACK_IPV4}:${addr.port}/api/voice`;

  try {
    const unauth = await fetch(`${baseUrl}/duplex-settings`);
    assert.equal(unauth.status, 401);

    const forbiddenAutoApprove = await fetch(`${baseUrl}/duplex-settings`, {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ voiceAutoApproveAllowed: true }),
    });
    assert.equal(forbiddenAutoApprove.status, 400);

    const putRes = await fetch(`${baseUrl}/duplex-settings`, {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        enabled: true,
        ttsEnabled: true,
        ttsBackend: "browser",
        ttsApiKey: "sk-never-echo-5678",
      }),
    });
    assert.equal(putRes.status, 200);
    const putText = await putRes.text();
    assert.equal(putText.includes("sk-never-echo-5678"), false);
    const putJson = JSON.parse(putText) as {
      settings: { ttsApiKeyConfigured: boolean; ttsApiKeyHint: string; voiceAutoApproveAllowed: boolean };
    };
    assert.equal(putJson.settings.ttsApiKeyConfigured, true);
    assert.equal(putJson.settings.ttsApiKeyHint, "••••5678");
    assert.equal(putJson.settings.voiceAutoApproveAllowed, false);

    const ttsRes = await fetch(`${baseUrl}/tts`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ text: "Browser fallback works" }),
    });
    assert.equal(ttsRes.status, 200);
    const ttsJson = (await ttsRes.json()) as { mode: string; audioBase64: null };
    assert.equal(ttsJson.mode, "browser");
    assert.equal(ttsJson.audioBase64, null);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

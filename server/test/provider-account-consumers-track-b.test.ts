import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import express from "express";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-578-trackb-"));
const dataDir = path.join(tmpRoot, "data");
fs.mkdirSync(dataDir, { recursive: true });
const MASTER = Buffer.from("sovrel-track-b-master-secret-0123456789abcdef", "utf8");
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = MASTER.toString("utf8");

const dbMod = await import("../src/db.js");
const { createSessionToken } = await import("../src/auth.js");
const { createRelayStation, deleteRelayStation, updateRelayStation } = await import(
  "../src/accounts/relayStations.js"
);
const { ProviderAccountError } = await import("../src/accounts/types.js");
const { ensureModelGatewaySchema } = await import("../src/db/modelGatewaySchema.js");
const { SqliteModelEndpointRepository } = await import("../src/db/modelGatewayRepository.js");
const { ModelGatewayError } = await import("../src/modelGateway/errors.js");
const { ModelEndpointService } = await import("../src/modelGateway/service.js");
const { VaultEndpointResolver } = await import("../src/modelGateway/chat/endpointResolver.js");
const {
  probeLocalVoiceCli,
  setUserVoiceSettings,
  transcribeVoiceAudio,
  VoiceSttError,
} = await import("../src/voiceStt.js");
const { setUserVoiceDuplexSettings } = await import("../src/voice/duplexConfig.js");
const { synthesizeVoiceSpeech } = await import("../src/voice/tts.js");
const { VoiceError } = await import("../src/voice/types.js");
const {
  ensureMeetingsSchema,
  getMeetingsSettingsStored,
  saveMeetingsSettings,
} = await import("../src/meetings/store.js");
const { runDiarizationAdapter } = await import("../src/meetings/diarizationAdapters.js");
const { createMeetingsRouter } = await import("../src/meetings/router.js");
const { MeetingError } = await import("../src/meetings/types.js");
const {
  deleteRelayQuotaMonitor,
  listRelayQuotas,
  refreshRelayQuota,
  RelayQuotaError,
  resetRelayQuotaStateForTests,
  updateRelayQuotaMonitor,
} = await import("../src/usage/relayQuota.js");
const { quotaSecretPath, readQuotaSecretWithMigration } = await import(
  "../src/usage/relayQuotaSecrets.js"
);

const userA = "u-578-a";
const userB = "u-578-b";
for (const id of [userA, userB]) {
  dbMod.createUser({ id, username: id, passwordHash: "unused", role: "admin" });
}
const relayOptsFor = (ownerUserId: string) => ({ dataDir, ownerUserId, masterSecret: MASTER });

function createTestServer() {
  const seenAuth: string[] = [];
  const server = http.createServer((req, res) => {
    seenAuth.push(String(req.headers.authorization ?? ""));
    if (req.url === "/v1/audio/transcriptions") {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          text: "hello from relay",
          duration: 2,
          segments: [{ speaker: "Alice", start: 0, end: 2, text: "hello from relay" }],
        }),
      );
      return;
    }
    if (req.url === "/v1/audio/speech") {
      res.setHeader("content-type", "audio/mpeg");
      res.end(Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00]));
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        data: { account: "relay-acct", remaining: 12.5, used: 2.5, limit: 15, currency: "USD" },
      }),
    );
  });
  return { server, seenAuth };
}

test.after(() => {
  resetRelayQuotaStateForTests();
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* ignore transient lock */
  }
});

test("Direct Models reuses chat-scoped accounts, pins origin, zeroizes buffers, and keeps public projection clean", async () => {
  const mem = new DatabaseSync(":memory:");
  mem.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL);
    INSERT INTO users (id, username) VALUES ('${userA}', 'a'), ('${userB}', 'b');
    CREATE TABLE model_gateway_endpoints (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      id TEXT NOT NULL UNIQUE,
      schema_version TEXT NOT NULL CHECK (schema_version = 'model-endpoint-v1'),
      display_name TEXT NOT NULL,
      protocol TEXT NOT NULL CHECK (protocol IN ('openai-compatible-chat','openai-responses','anthropic-messages','gemini-generate-content')),
      base_url TEXT NOT NULL,
      network_class TEXT NOT NULL CHECK (network_class IN ('public-https','owner-private','loopback')),
      auth_mode TEXT NOT NULL CHECK (auth_mode IN ('bearer','anthropic-api-key','gemini-api-key','none')),
      enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
      revision INTEGER NOT NULL CHECK (revision >= 1),
      credential_revision INTEGER,
      models_json TEXT NOT NULL DEFAULT '[]',
      timeouts_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, id)
    );
  `);
  ensureModelGatewaySchema(mem);
  ensureModelGatewaySchema(mem);

  const chatStation = createRelayStation(
    { name: "Chat Relay", baseUrl: "https://chat-relay.example.com", apiKey: "sk-chat-initial-11111111", scopes: ["chat"] },
    relayOptsFor(userA),
  ).station;
  const audioOnly = createRelayStation(
    { name: "Audio Only", baseUrl: "https://audio-only.example.com", apiKey: "sk-audio-only-22222222", scopes: ["audio"] },
    relayOptsFor(userA),
  ).station;
  const userBStation = createRelayStation(
    { name: "User B Chat", baseUrl: "https://chat-b.example.com", apiKey: "sk-user-b-33333333", scopes: ["chat"] },
    relayOptsFor(userB),
  ).station;

  const repository = new SqliteModelEndpointRepository(mem);
  const service = new ModelEndpointService({
    repository,
    getMasterSecret: () => MASTER,
    relayOptions: { dataDir, masterSecret: MASTER },
  });

  const baseInput = {
    displayName: "Guard Check",
    protocol: "openai-compatible-chat" as const,
    baseUrl: "https://chat-relay.example.com/v1",
    networkClass: "public-https" as const,
    authMode: "bearer" as const,
  };
  assert.throws(
    () => service.createEndpoint(userA, { ...baseInput, providerAccountId: "../evil" }),
    (err: unknown) => err instanceof ModelGatewayError && err.code === "invalid_provider_account",
  );
  assert.throws(
    () => service.createEndpoint(userA, { ...baseInput, credential: "sk-manual-99999999", providerAccountId: chatStation.id }),
    (err: unknown) => err instanceof ModelGatewayError && err.code === "credential_present",
  );
  assert.throws(
    () => service.createEndpoint(userA, { ...baseInput, baseUrl: "https://audio-only.example.com/v1", providerAccountId: audioOnly.id }),
    (err: unknown) => err instanceof ModelGatewayError && err.code === "scope_not_permitted",
  );
  assert.throws(
    () => service.createEndpoint(userA, { ...baseInput, baseUrl: "https://chat-b.example.com/v1", providerAccountId: userBStation.id }),
    (err: unknown) => err instanceof ModelGatewayError && err.code === "station_not_found",
  );
  assert.throws(
    () => service.createEndpoint(userA, { ...baseInput, baseUrl: "https://evil.example.com/v1", providerAccountId: chatStation.id }),
    (err: unknown) => err instanceof ModelGatewayError && err.code === "network_policy_mismatch",
  );
  assert.throws(
    () =>
      service.createEndpoint(userA, {
        ...baseInput,
        baseUrl: "http://127.0.0.1:11434/v1",
        networkClass: "loopback",
        authMode: "none",
        providerAccountId: chatStation.id,
      }),
    (err: unknown) => err instanceof ModelGatewayError && err.code === "protocol_auth_mismatch",
  );

  const created = service.createEndpoint(userA, {
    displayName: "Linked Chat",
    protocol: "anthropic-messages",
    baseUrl: "https://chat-relay.example.com/v1",
    networkClass: "public-https",
    authMode: "anthropic-api-key",
    providerAccountId: chatStation.id,
    models: [{ modelId: "claude-sonnet-4-5", capabilities: { streaming: "supported" } }],
  });
  assert.equal(created.providerAccountId, chatStation.id);
  assert.equal(created.credentialConfigured, true);
  assert.equal(created.credentialRevision, null);
  assert.equal(created.enabled, true);
  assert.equal(repository.getCredential(userA, created.id), null);

  const projection = service.getPublicProjection(userA, created.id);
  assert.deepEqual(Object.keys(projection).sort(), [
    "available",
    "displayName",
    "id",
    "models",
    "protocol",
    "schemaVersion",
  ]);
  assert.equal(projection.available, true);

  assert.throws(
    () => service.setCredential(userA, created.id, { expectedCredentialRevision: null, credential: "sk-manual-1234" }),
    (err: unknown) => err instanceof ModelGatewayError && err.status === 409 && err.code === "provider_account_linked",
  );

  updateRelayStation(chatStation.id, { apiKey: "sk-chat-rotated-88888888" }, relayOptsFor(userA));
  let capturedBuf: Buffer | null = null;
  await service.withCredential(userA, created.id, async (buf) => {
    capturedBuf = buf;
    assert.equal(buf.toString("utf8"), "sk-chat-rotated-88888888");
  });
  assert.ok(capturedBuf!.every((b) => b === 0));

  const blockedResolver = new VaultEndpointResolver({
    repository,
    relayOptions: { dataDir, masterSecret: MASTER },
    lookup: async () => ["169.254.169.254"],
  });
  await assert.rejects(
    () => blockedResolver.acquire({ userId: userA, endpointId: created.id }),
    (err: unknown) => err instanceof ModelGatewayError && err.code === "network_policy_mismatch",
  );

  const okResolver = new VaultEndpointResolver({
    repository,
    relayOptions: { dataDir, masterSecret: MASTER },
    lookup: async () => ["93.184.216.34"],
  });
  const lease = await okResolver.acquire({ userId: userA, endpointId: created.id });
  assert.equal(lease.credential?.toString("utf8"), "sk-chat-rotated-88888888");
  const leaseBuf = lease.credential!;
  lease.release();
  assert.ok(leaseBuf.every((b) => b === 0));

  assert.throws(
    () => service.updateEndpoint(userA, created.id, { expectedRevision: created.revision, providerAccountId: null, enabled: true }),
    (err: unknown) => err instanceof ModelGatewayError && err.code === "credential_required",
  );
  const unlinked = service.updateEndpoint(userA, created.id, { expectedRevision: created.revision, providerAccountId: null });
  assert.equal(unlinked.providerAccountId, null);
  assert.equal(unlinked.enabled, false);
  assert.equal(unlinked.credentialConfigured, false);
});

test("Voice STT and Duplex TTS reuse audio-scoped accounts and preserve ADR 0035 gates", async () => {
  const { server, seenAuth } = createTestServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const relayOptions = { dataDir, masterSecret: MASTER };
  try {
    const localAudio = createRelayStation(
      { name: "Local Audio", baseUrl: `http://127.0.0.1:${port}`, apiKey: "sk-voice-live-55555555", scopes: ["audio"], networkClass: "loopback" },
      relayOptsFor(userA),
    ).station;
    const privateAudio = createRelayStation(
      { name: "Private LAN Audio", baseUrl: "http://192.168.1.50:8080", apiKey: "sk-private-lan-66666666", scopes: ["audio"], networkClass: "owner-private" },
      relayOptsFor(userA),
    ).station;
    const chatOnly = createRelayStation(
      { name: "Chat Only", baseUrl: "https://chat-only-voice.example.com", apiKey: "sk-chat-only-77777777", scopes: ["chat"] },
      relayOptsFor(userA),
    ).station;

    assert.equal(probeLocalVoiceCli({ envPath: "" }).autoDownloadDisabled, true);
    assert.throws(
      () => setUserVoiceSettings(userA, { backend: "api", providerAccountId: chatOnly.id }, { relayOptions }),
      (err: unknown) => err instanceof VoiceSttError && err.code === "scope_not_permitted",
    );
    assert.throws(
      () => setUserVoiceSettings(userA, { backend: "api", providerAccountId: localAudio.id, apiKey: "sk-manual-1234" }, { relayOptions }),
      (err: unknown) => err instanceof VoiceSttError && err.code === "invalid_request",
    );

    const savedStt = setUserVoiceSettings(userA, { backend: "api", providerAccountId: localAudio.id }, { relayOptions });
    assert.equal(savedStt.enabled, false);
    assert.equal(savedStt.providerAccountId, localAudio.id);
    assert.equal(savedStt.apiKeyConfigured, true);
    await assert.rejects(
      () => transcribeVoiceAudio(userA, { audioBase64: Buffer.from("RIFF1234WAVE").toString("base64") }, { relayOptions }),
      (err: unknown) => err instanceof VoiceSttError && err.code === "voice_disabled",
    );

    setUserVoiceSettings(userA, { enabled: true }, { relayOptions });
    const transcribed = await transcribeVoiceAudio(
      userA,
      { audioBase64: Buffer.from("RIFF1234WAVE").toString("base64"), mimeType: "audio/wav" },
      { relayOptions },
    );
    assert.equal(transcribed.text, "hello from relay");
    assert.equal(seenAuth.at(-1), "Bearer sk-voice-live-55555555");

    assert.throws(
      () => setUserVoiceDuplexSettings(userA, { ttsBackend: "openai-compatible", ttsProviderAccountId: privateAudio.id }, { relayOptions }),
      (err: unknown) => err instanceof VoiceError && err.code === "blocked_tts_url",
    );
    assert.throws(
      () => setUserVoiceDuplexSettings(userA, { ttsBackend: "openai-compatible", ttsProviderAccountId: localAudio.id, ttsAllowLoopbackEndpoint: false }, { relayOptions }),
      (err: unknown) => err instanceof VoiceError && err.code === "blocked_tts_url",
    );
    const savedDuplex = setUserVoiceDuplexSettings(
      userA,
      { ttsEnabled: true, ttsBackend: "openai-compatible", ttsProviderAccountId: localAudio.id, ttsAllowLoopbackEndpoint: true },
      { relayOptions },
    );
    assert.equal(savedDuplex.voiceAutoApproveAllowed, false);
    assert.equal(savedDuplex.ttsProviderAccountId, localAudio.id);

    const tts = await synthesizeVoiceSpeech(userA, { text: "Hello voice" }, { relayOptions });
    assert.equal(tts.mode, "audio");
    assert.equal(seenAuth.at(-1), "Bearer sk-voice-live-55555555");

    const pubAudio = createRelayStation(
      { name: "Public Audio", baseUrl: "https://tts-rebind.example.com", apiKey: "sk-tts-public-88888888", scopes: ["audio"] },
      relayOptsFor(userA),
    ).station;
    setUserVoiceDuplexSettings(
      userA,
      { ttsEnabled: true, ttsBackend: "openai-compatible", ttsProviderAccountId: pubAudio.id },
      { relayOptions },
    );
    await assert.rejects(
      () => synthesizeVoiceSpeech(userA, { text: "Blocked DNS" }, { relayOptions, lookupFn: async () => [{ address: "169.254.169.254" }] }),
      (err: unknown) => err instanceof VoiceError && err.code === "blocked_tts_url",
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Meetings diarization reuses audio-scoped accounts with router validation, origin pinning, and SSRF guards", async () => {
  ensureMeetingsSchema();
  const relayOptions = { dataDir, masterSecret: MASTER };
  const audioStation = createRelayStation(
    { name: "Meeting Audio", baseUrl: "https://meeting-relay.example.com", apiKey: "sk-meeting-secret-99999999", scopes: ["audio"] },
    relayOptsFor(userA),
  ).station;
  const chatOnly = createRelayStation(
    { name: "Meeting Chat Only", baseUrl: "https://meeting-chat.example.com", apiKey: "sk-meeting-chat-00000000", scopes: ["chat"] },
    relayOptsFor(userA),
  ).station;

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const cookies: Record<string, string> = {};
    for (const part of String(req.headers.cookie ?? "").split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) cookies[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
    }
    (req as express.Request & { cookies: Record<string, string> }).cookies = cookies;
    next();
  });
  app.use("/api/meetings", createMeetingsRouter({ dataDir, masterSecret: MASTER, relayOptions }));
  const routerServer = http.createServer(app);
  await new Promise<void>((resolve) => routerServer.listen(0, "127.0.0.1", resolve));
  const routerPort = (routerServer.address() as { port: number }).port;
  const cookieHeader = `ch_session=${createSessionToken(userA)}`;
  try {
    const putSettings = (body: unknown) =>
      fetch(`http://127.0.0.1:${routerPort}/api/meetings/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json", cookie: cookieHeader },
        body: JSON.stringify(body),
      });

    const cliRes = await putSettings({ providers: { "local-cli": { providerAccountId: audioStation.id } } });
    assert.equal(cliRes.status, 400);
    assert.equal(((await cliRes.json()) as { code?: string }).code, "invalid_provider_account");

    const comboRes = await putSettings({
      providers: { "openai-diarize": { providerAccountId: audioStation.id, apiKey: "sk-manual-conflict-1234" } },
    });
    assert.equal(comboRes.status, 400);
    assert.equal(((await comboRes.json()) as { code?: string }).code, "invalid_request");

    const scopeRes = await putSettings({ providers: { "openai-diarize": { providerAccountId: chatOnly.id } } });
    assert.equal(scopeRes.status, 403);
    assert.equal(((await scopeRes.json()) as { code?: string }).code, "scope_not_permitted");

    const okRes = await putSettings({ providers: { "openai-diarize": { providerAccountId: audioStation.id } } });
    assert.equal(okRes.status, 200);
  } finally {
    await new Promise<void>((resolve) => routerServer.close(() => resolve()));
  }

  const audioFile = path.join(tmpRoot, "meeting.wav");
  fs.writeFileSync(audioFile, Buffer.from("RIFF\x00\x00\x00\x00WAVE"));
  const stored = getMeetingsSettingsStored(userA);
  stored.providers["openai-diarize"] = { apiBaseUrl: "https://meeting-chat.example.com/v1", model: "gpt-4o-transcribe-diarize", apiKeyEnc: null, apiKeyHint: null, providerAccountId: chatOnly.id };
  await assert.rejects(
    () => runDiarizationAdapter("openai-diarize", stored, audioFile, "audio/wav", "en", { userId: userA, relayOptions, lookupFn: async () => [{ address: "93.184.216.34" }] }),
    (err: unknown) => err instanceof MeetingError && err.code === "scope_not_permitted",
  );

  stored.providers["openai-diarize"] = { apiBaseUrl: "https://attacker.example.com/v1", model: "gpt-4o-transcribe-diarize", apiKeyEnc: null, apiKeyHint: null, providerAccountId: audioStation.id };
  await assert.rejects(
    () => runDiarizationAdapter("openai-diarize", stored, audioFile, "audio/wav", "en", { userId: userA, relayOptions, lookupFn: async () => [{ address: "93.184.216.34" }] }),
    (err: unknown) => err instanceof MeetingError && err.code === "origin_mismatch",
  );

  stored.providers["openai-diarize"] = { apiBaseUrl: audioStation.codexUrl, model: "gpt-4o-transcribe-diarize", apiKeyEnc: null, apiKeyHint: null, providerAccountId: audioStation.id };
  saveMeetingsSettings(userA, stored);
  await assert.rejects(
    () => runDiarizationAdapter("openai-diarize", getMeetingsSettingsStored(userA), audioFile, "audio/wav", "en", { userId: userA, relayOptions, lookupFn: async () => [{ address: "10.0.0.5" }] }),
    (err: unknown) => err instanceof MeetingError && err.code === "ssrf_blocked",
  );

  let authHeader = "";
  const parsed = await runDiarizationAdapter("openai-diarize", getMeetingsSettingsStored(userA), audioFile, "audio/wav", "en", {
    userId: userA,
    relayOptions,
    lookupFn: async () => [{ address: "93.184.216.34" }],
    fetchImpl: async (_url, init) => {
      authHeader = String((init?.headers as Record<string, string>)?.Authorization ?? "");
      return new Response(JSON.stringify({ duration: 3, segments: [{ speaker: "Alice", start: 0, end: 3, text: "Hi team" }] }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  assert.equal(authHeader, "Bearer sk-meeting-secret-99999999");
  assert.equal(parsed.segments[0]?.text, "Hi team");

  await assert.rejects(
    () =>
      runDiarizationAdapter("openai-diarize", getMeetingsSettingsStored(userA), audioFile, "audio/wav", "en", {
        userId: userA,
        relayOptions,
        lookupFn: async () => [{ address: "93.184.216.34" }],
        fetchImpl: async () => new Response("upstream echoed sk-meeting-secret-99999999", { status: 500 }),
      }),
    (err: unknown) => err instanceof MeetingError && !err.message.includes("sk-meeting-secret-99999999") && err.message.includes("[REDACTED]"),
  );
});

test("Usage Relay Quota reuses usage-read accounts, migrates legacy plaintext to v2, and fails closed on tamper", async () => {
  const { server, seenAuth } = createTestServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const usageStation = createRelayStation(
      { name: "Usage Relay", baseUrl: `http://127.0.0.1:${port}`, apiKey: "sk-usage-live-12345678", scopes: ["usage-read"], networkClass: "loopback" },
      relayOptsFor(userA),
    ).station;
    const chatOnly = createRelayStation(
      { name: "Not Usage", baseUrl: `http://127.0.0.1:${port}`, apiKey: "sk-not-usage-87654321", scopes: ["chat"], networkClass: "loopback" },
      relayOptsFor(userA),
    ).station;

    const listed = listRelayQuotas(userA, Date.now(), { relayOptions: relayOptsFor(userA) });
    assert.ok(listed.availableAccounts?.some((a) => a.id === usageStation.id));
    assert.equal(listed.availableAccounts?.some((a) => a.id === chatOnly.id), false);

    assert.throws(
      () =>
        updateRelayQuotaMonitor(
          userA,
          { name: "Bad Scope", adapter: "sub2api", baseUrl: `http://127.0.0.1:${port}/balance`, refreshIntervalSec: 60, enabled: true, providerAccountId: chatOnly.id },
          Date.now(),
          { relayOptions: relayOptsFor(userA) },
        ),
      (err: unknown) => err instanceof RelayQuotaError && err.code === "scope_not_permitted",
    );

    const linked = updateRelayQuotaMonitor(
      userA,
      { name: "Linked Monitor", adapter: "sub2api", baseUrl: `http://127.0.0.1:${port}/balance`, refreshIntervalSec: 60, enabled: true, providerAccountId: usageStation.id },
      Date.now(),
      { relayOptions: relayOptsFor(userA) },
    );
    assert.equal(fs.existsSync(quotaSecretPath(userA, linked.id, dataDir)), false);
    const snap = await refreshRelayQuota(userA, linked.id, Date.now(), { relayOptions: relayOptsFor(userA) });
    assert.equal(snap.status, "ok");
    assert.equal(snap.remaining, 12.5);
    assert.equal(seenAuth.at(-1), "Bearer sk-usage-live-12345678");

    deleteRelayStation(usageStation.id, relayOptsFor(userA));
    const missingSnap = await refreshRelayQuota(userA, linked.id, Date.now(), { relayOptions: relayOptsFor(userA) });
    assert.equal(missingSnap.status, "no_key");
    assert.equal(missingSnap.errorCode, "provider_account_missing");
    deleteRelayQuotaMonitor(userA, linked.id, { relayOptions: relayOptsFor(userA) });

    const legacyMonitor = updateRelayQuotaMonitor(
      userA,
      { name: "Legacy Plaintext", adapter: "sub2api", baseUrl: `http://127.0.0.1:${port}/balance`, refreshIntervalSec: 60, enabled: true },
      Date.now(),
      { relayOptions: relayOptsFor(userA) },
    );
    const legacyFile = quotaSecretPath(userA, legacyMonitor.id, dataDir);
    fs.mkdirSync(path.dirname(legacyFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(legacyFile, JSON.stringify({ apiKey: "sk-legacy-plain-4321" }), { mode: 0o600 });

    const migrated = await refreshRelayQuota(userA, legacyMonitor.id, Date.now(), { relayOptions: relayOptsFor(userA) });
    assert.equal(migrated.status, "ok");
    assert.equal(seenAuth.at(-1), "Bearer sk-legacy-plain-4321");
    const afterDisk = fs.readFileSync(legacyFile, "utf8");
    assert.equal(afterDisk.includes("sk-legacy-plain-4321"), false);
    const parsedV2 = JSON.parse(afterDisk) as { version: number; ownerScope: string; apiKeyEnc: string };
    assert.equal(parsedV2.version, 2);
    assert.equal(parsedV2.ownerScope, `relay-quota:${userA}`);
    assert.match(parsedV2.apiKeyEnc, /^v1\./);

    assert.throws(
      () => readQuotaSecretWithMigration(userA, legacyMonitor.id, 1, { dataDir, masterSecret: crypto.randomBytes(32) }),
      (err: unknown) => err instanceof ProviderAccountError && err.code === "credential_corrupt",
    );
    const userBFile = quotaSecretPath(userB, legacyMonitor.id, dataDir);
    fs.mkdirSync(path.dirname(userBFile), { recursive: true, mode: 0o700 });
    fs.copyFileSync(legacyFile, userBFile);
    assert.throws(
      () => readQuotaSecretWithMigration(userB, legacyMonitor.id, 1, { dataDir, masterSecret: MASTER }),
      (err: unknown) => err instanceof ProviderAccountError && err.code === "credential_corrupt",
    );

    fs.writeFileSync(legacyFile, JSON.stringify({ ...parsedV2, apiKeyEnc: `${parsedV2.apiKeyEnc.slice(0, -2)}AA` }));
    await assert.rejects(
      () => refreshRelayQuota(userA, legacyMonitor.id, Date.now(), { relayOptions: relayOptsFor(userA) }),
      (err: unknown) => err instanceof RelayQuotaError && err.status === 500 && err.code === "credential_corrupt",
    );

    const recovered = updateRelayQuotaMonitor(
      userA,
      { id: legacyMonitor.id, name: "Legacy Plaintext", adapter: "sub2api", baseUrl: `http://127.0.0.1:${port}/balance`, refreshIntervalSec: 60, enabled: true, apiKey: "sk-recovered-key-9999" },
      Date.now(),
      { relayOptions: relayOptsFor(userA) },
    );
    assert.equal(recovered.maskedSecret, "••••9999");
    const recoveredSnap = await refreshRelayQuota(userA, legacyMonitor.id, Date.now(), { relayOptions: relayOptsFor(userA) });
    assert.equal(recoveredSnap.status, "ok");
    assert.equal(seenAuth.at(-1), "Bearer sk-recovered-key-9999");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

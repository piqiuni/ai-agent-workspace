import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import express, { type NextFunction, type Request, type Response } from "express";

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-meetings-test-"));
const prevDataDir = process.env.CODEX_HUB_DATA;
process.env.CODEX_HUB_DATA = tmpDataDir;

const { db } = await import("../src/db.js");
const { createSessionToken } = await import("../src/auth.js");
const { REMOTE_CSP_POLICY } = await import("../src/remoteSecurity.js");
const { exportVaultBundle } = await import("../src/vault/service.js");
const {
  apiKeyHintOf,
  decryptMeetingApiKey,
  encryptMeetingApiKey,
  redactMeetingSecret,
} = await import("../src/meetings/crypto.js");
const {
  assertResolvedProviderHost,
  assertSafeProviderBaseUrl,
  MAX_GEMINI_INLINE_BYTES,
  parseDeepgramResponse,
  parseGeminiAudioResponse,
  parseOpenAiDiarizeResponse,
  probeLocalDiarizationCli,
  runDiarizationAdapter,
} = await import("../src/meetings/diarizationAdapters.js");
const { createMeetingsRouter } = await import("../src/meetings/router.js");
const { ensureMeetingsSchema } = await import("../src/meetings/store.js");
const { MeetingError, parseByteRange } = await import("../src/meetings/types.js");

const TEST_MASTER_SECRET = crypto.randomBytes(32);
const USER_A = "mtg-user-a";
const USER_B = "mtg-user-b";

function buildFakeWav(payloadLength = 2048): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + payloadLength, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(payloadLength, 40);
  const body = Buffer.alloc(payloadLength);
  for (let i = 0; i < payloadLength; i += 1) body[i] = i % 251;
  return Buffer.concat([header, body]);
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

let server: http.Server;
let baseUrl = "";
let mockFetchImpl: typeof fetch = async () => {
  throw new Error("Unexpected outbound fetch");
};
let mockLookupFn = async () => [{ address: "93.184.216.34" }];
let mockEnvPath = "";

before(async () => {
  ensureMeetingsSchema(db);
  const now = Date.now();
  db.prepare(
    `INSERT OR IGNORE INTO users (id, username, password_hash, role, created_at)
     VALUES (?, 'alice-mtg', 'hash', 'admin', ?), (?, 'bob-mtg', 'hash', 'member', ?)`,
  ).run(USER_A, now, USER_B, now);

  const app = express();
  app.use(express.json({ limit: "2mb" }));
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const rawCookie = req.headers.cookie ?? "";
    const parsedCookies: Record<string, string> = {};
    for (const part of rawCookie.split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) parsedCookies[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
    }
    (req as Request & { cookies: Record<string, string> }).cookies = parsedCookies;
    next();
  });

  const router = createMeetingsRouter({
    dataDir: tmpDataDir,
    masterSecret: TEST_MASTER_SECRET,
    fetchImpl: (...args) => mockFetchImpl(...args),
    lookupFn: (host) => mockLookupFn(host),
    get envPath() {
      return mockEnvPath;
    },
  });
  app.use("/api/meetings", router);

  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object") {
        baseUrl = `http://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });
});

after(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  try {
    db.close();
  } catch {
    /* ignore */
  }
  if (prevDataDir === undefined) delete process.env.CODEX_HUB_DATA;
  else process.env.CODEX_HUB_DATA = prevDataDir;
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
});

async function apiReq(
  route: string,
  init: RequestInit = {},
  userId = USER_A,
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Cookie", `ch_session=${createSessionToken(userId)}`);
  return fetch(`${baseUrl}${route}`, { ...init, headers });
}

test("REMOTE_CSP_POLICY explicitly allows same-origin and blob media playback", () => {
  assert.match(REMOTE_CSP_POLICY, /\bmedia-src\s+'self'\s+blob:;/);
});

test("AES-256-GCM key encryption round-trips, rejects tampering, and redacts secrets", () => {
  const fakeSecret = `dg-test-${crypto.randomBytes(8).toString("hex")}`;
  const enc = encryptMeetingApiKey(fakeSecret, TEST_MASTER_SECRET);
  assert.ok(enc.startsWith("v1."));
  assert.equal(enc.includes(fakeSecret), false);
  assert.equal(decryptMeetingApiKey(enc, TEST_MASTER_SECRET), fakeSecret);
  assert.equal(apiKeyHintOf(fakeSecret), `••••${fakeSecret.slice(-4)}`);

  const tampered = `${enc.slice(0, -2)}AA`;
  assert.throws(
    () => decryptMeetingApiKey(tampered, TEST_MASTER_SECRET),
    (err: unknown) => err instanceof MeetingError && err.code === "api_key_decrypt_failed",
  );

  assert.throws(
    () => decryptMeetingApiKey(enc, crypto.randomBytes(32)),
    (err: unknown) => err instanceof MeetingError && err.code === "api_key_decrypt_failed",
  );

  const redacted = redactMeetingSecret(
    `Auth failed: Token ${fakeSecret} Bearer other-tok x-goog-api-key: goog-val ?api_key=query-val`,
    fakeSecret,
  );
  assert.equal(redacted.includes(fakeSecret), false);
  assert.equal(redacted.includes("other-tok"), false);
  assert.equal(redacted.includes("goog-val"), false);
  assert.equal(redacted.includes("query-val"), false);
});

test("SSRF and TLS guard rejects cleartext non-loopback, query/hash, NAT64/6to4/Teredo, metadata, and DNS rebinding", async () => {
  assert.equal(assertSafeProviderBaseUrl("http://127.0.0.1:8080/v1"), "http://127.0.0.1:8080/v1");
  assert.equal(assertSafeProviderBaseUrl("http://localhost:9000"), "http://localhost:9000");
  assert.equal(assertSafeProviderBaseUrl("https://api.deepgram.com/v1"), "https://api.deepgram.com/v1");

  const metadataHost = ["169", "254", "169", "254"].join(".");
  const privateHost = ["10", "0", "0", "5"].join(".");
  const nat64 = `http://[64:ff9b::${metadataHost}]/v1`;
  const nat64Https = `https://[64:ff9b::${metadataHost}]/v1`;
  const blocked = [
    "http://api.deepgram.com/v1",
    "https://api.deepgram.com/v1?evil=1",
    "https://api.deepgram.com/v1#frag",
    `https://${metadataHost}/latest/meta-data`,
    "https://metadata.google.internal./computeMetadata/v1",
    "https://instance-data.ec2.internal./latest",
    `https://${privateHost}:8080`,
    nat64,
    nat64Https,
    "https://[2002:a9fe:a9fe::]/v1",
    "https://[2001:0000::]/v1",
    "https://[::a9fe:a9fe]/v1",
    "file:///etc/passwd",
    "https://user:pass@api.deepgram.com/v1",
    "https://internal.service.local/api",
  ];
  for (const url of blocked) {
    assert.throws(
      () => assertSafeProviderBaseUrl(url),
      (err: unknown) => err instanceof MeetingError,
      `Expected SSRF/TLS rejection for ${url}`,
    );
  }

  await assert.rejects(
    () =>
      assertResolvedProviderHost("https://rebind.example.com/v1", async () => [
        { address: metadataHost },
      ]),
    (err: unknown) => err instanceof MeetingError && err.code === "ssrf_blocked",
  );
  await assert.rejects(
    () =>
      assertResolvedProviderHost("https://rebind-loopback.example.com/v1", async () => [
        { address: "127.0.0.1" },
      ]),
    (err: unknown) => err instanceof MeetingError && err.code === "ssrf_blocked",
  );
  assert.equal(
    await assertResolvedProviderHost("https://public.example.com/v1", async () => [
      { address: "93.184.216.34" },
    ]),
    "https://public.example.com/v1",
  );
});

test("runDiarizationAdapter checks stat.size before reading oversized audio and redacts network errors", async () => {
  const bigFile = path.join(tmpDataDir, "sparse-oversized.wav");
  const fd = fs.openSync(bigFile, "w");
  fs.ftruncateSync(fd, MAX_GEMINI_INLINE_BYTES + 1);
  fs.closeSync(fd);

  const testKey = `gem-test-${crypto.randomBytes(6).toString("hex")}`;
  let fetchCalled = false;
  try {
    await assert.rejects(
      () =>
        runDiarizationAdapter(
          "gemini-audio",
          {
            activeProvider: "gemini-audio",
            language: "en",
            localCliPath: "",
            localModelPath: "",
            updatedAt: null,
            providers: {
              deepgram: { apiBaseUrl: "https://api.deepgram.com/v1", model: "nova-2", apiKeyEnc: null, apiKeyHint: null },
              "openai-diarize": { apiBaseUrl: "https://api.openai.com/v1", model: "gpt-4o-transcribe-diarize", apiKeyEnc: null, apiKeyHint: null },
              "gemini-audio": {
                apiBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
                model: "gemini-2.0-flash",
                apiKeyEnc: encryptMeetingApiKey(testKey, TEST_MASTER_SECRET),
                apiKeyHint: apiKeyHintOf(testKey),
              },
              "local-cli": { apiBaseUrl: "", model: "", apiKeyEnc: null, apiKeyHint: null },
            },
          },
          bigFile,
          "audio/wav",
          "en",
          {
            masterSecret: TEST_MASTER_SECRET,
            lookupFn: async () => [{ address: "93.184.216.34" }],
            fetchImpl: async () => {
              fetchCalled = true;
              throw new Error("should not call fetch");
            },
          },
        ),
      (err: unknown) =>
        err instanceof MeetingError &&
        err.status === 413 &&
        err.code === "gemini_audio_too_large",
    );
    assert.equal(fetchCalled, false);
  } finally {
    fs.rmSync(bigFile, { force: true });
  }
});

test("settings API encrypts keys write-only and local BYO probe enforces autoDownloadDisabled", async () => {
  const secretVal = `dg-mock-${crypto.randomBytes(8).toString("hex")}`;
  const putRes = await apiReq("/api/meetings/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      activeProvider: "deepgram",
      language: "en",
      providers: {
        deepgram: {
          apiBaseUrl: "https://api.deepgram.com/v1",
          model: "nova-2",
          apiKey: secretVal,
        },
      },
    }),
  });
  assert.equal(putRes.status, 200);
  const putBody = (await putRes.json()) as {
    settings: { providers: { deepgram: { apiKeyConfigured: boolean; apiKeyHint: string } }; autoDownloadDisabled: boolean };
  };
  assert.equal(putBody.settings.autoDownloadDisabled, true);
  assert.equal(putBody.settings.providers.deepgram.apiKeyConfigured, true);
  assert.equal(putBody.settings.providers.deepgram.apiKeyHint, `••••${secretVal.slice(-4)}`);
  assert.equal(JSON.stringify(putBody).includes(secretVal), false);

  const row = db
    .prepare(`SELECT providers_json FROM meetings_settings WHERE user_id = ?`)
    .get(USER_A) as { providers_json: string };
  assert.equal(row.providers_json.includes(secretVal), false);

  // SSRF rejected via HTTP route too.
  const metadataHost = ["169", "254", "169", "254"].join(".");
  const badUrlRes = await apiReq("/api/meetings/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      providers: { deepgram: { apiBaseUrl: `http://${metadataHost}/v1` } },
    }),
  });
  assert.equal(badUrlRes.status, 400);

  // Probe local mock CLI in isolated bin dir.
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-byo-bin-"));
  try {
    const mockName = process.platform === "win32" ? "whisperx.exe" : "whisperx";
    const mockBin = path.join(binDir, mockName);
    fs.writeFileSync(mockBin, "mock", { mode: 0o755 });
    mockEnvPath = binDir;

    const probe = probeLocalDiarizationCli({ envPath: binDir });
    assert.equal(probe.autoDownloadDisabled, true);
    assert.equal(probe.detectedCliPath?.toLowerCase(), mockBin.toLowerCase());
    assert.equal(probe.canRunOffline, true);

    const probeHttp = await apiReq("/api/meetings/probe-local");
    assert.equal(probeHttp.status, 200);
    const probeBody = (await probeHttp.json()) as { probe: { autoDownloadDisabled: boolean; detectedCliPath: string } };
    assert.equal(probeBody.probe.autoDownloadDisabled, true);
    assert.equal(probeBody.probe.detectedCliPath.toLowerCase(), mockBin.toLowerCase());
  } finally {
    mockEnvPath = "";
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test("diarization response parsers normalize Deepgram, OpenAI diarize, and Gemini audio outputs", () => {
  const deepgramUtterances = parseDeepgramResponse({
    metadata: { duration: 12.5 },
    results: {
      utterances: [
        { speaker: 0, start: 0.2, end: 4.1, transcript: "Welcome everyone.", confidence: 0.96 },
        { speaker: 1, start: 4.5, end: 9.0, transcript: "Thanks for joining.", confidence: 0.91 },
      ],
    },
  });
  assert.equal(deepgramUtterances.speakers.length, 2);
  assert.equal(deepgramUtterances.segments.length, 2);
  assert.equal(deepgramUtterances.durationMs, 12500);

  const deepgramWords = parseDeepgramResponse({
    results: {
      channels: [{
        alternatives: [{
          words: [
            { speaker: 0, punctuated_word: "Hello", start: 0.0, end: 0.4, confidence: 0.9 },
            { speaker: 0, punctuated_word: "team.", start: 0.4, end: 0.9, confidence: 0.9 },
            { speaker: 1, punctuated_word: "Hi!", start: 1.0, end: 1.4, confidence: 0.95 },
          ],
        }],
      }],
    },
  });
  assert.equal(deepgramWords.segments.length, 2);
  assert.equal(deepgramWords.segments[0]?.text, "Hello team.");

  const openai = parseOpenAiDiarizeResponse({
    duration: 20,
    segments: [
      { speaker: "Alice", start: 0, end: 5.5, text: "We decided to ship v2." },
      { speaker: "Bob", start: 6, end: 11, text: "I will follow up on docs by Friday." },
    ],
  });
  assert.equal(openai.speakers[0]?.label, "Alice");
  assert.equal(openai.segments.length, 2);

  const gemini = parseGeminiAudioResponse({
    candidates: [{
      content: {
        parts: [{
          text: '```json\n[{"speaker":"Host","startMs":0,"endMs":2200,"text":"Agreed on milestone one."}]\n```',
        }],
      },
    }],
  });
  assert.equal(gemini.speakers[0]?.label, "Host");
  assert.equal(gemini.segments[0]?.endMs, 2200);
});

test("parseByteRange validates single byte ranges accurately", () => {
  assert.equal(parseByteRange(undefined, 100), null);
  assert.deepEqual(parseByteRange("bytes=0-9", 100), { ok: true, start: 0, end: 9 });
  assert.deepEqual(parseByteRange("bytes=90-", 100), { ok: true, start: 90, end: 99 });
  assert.deepEqual(parseByteRange("bytes=-10", 100), { ok: true, start: 90, end: 99 });
  assert.deepEqual(parseByteRange("bytes=100-120", 100), { ok: false });
  assert.deepEqual(parseByteRange("bytes=20-10", 100), { ok: false });
  assert.deepEqual(parseByteRange("items=0-1", 100), { ok: false });
});

test("end-to-end flow: consent gate, resumable chunked upload, Range stream, transcribe, rename, analyze, Markdown, Promote-to-Plan, Vault exclusion, hard delete", async () => {
  // 1. Create meeting without consent -> upload init must fail closed.
  const createRes = await apiReq("/api/meetings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: "Q4 Architecture Review", language: "en" }),
  });
  assert.equal(createRes.status, 201);
  const { meeting } = (await createRes.json()) as { meeting: { id: string; consentAcknowledged: boolean } };
  assert.equal(meeting.consentAcknowledged, false);

  const wav = buildFakeWav(2560);
  const fullHash = sha256Hex(wav);
  const chunkSize = 1000;

  const blockedInit = await apiReq(`/api/meetings/${meeting.id}/upload/init`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filename: "review.wav",
      mimeType: "audio/wav",
      totalBytes: wav.byteLength,
      chunkSizeBytes: chunkSize,
      expectedSha256: fullHash,
    }),
  });
  assert.equal(blockedInit.status, 400);
  const blockedBody = (await blockedInit.json()) as { code: string };
  assert.equal(blockedBody.code, "consent_required");

  // 2. Acknowledge consent and test spoofed non-audio rejection.
  const ackRes = await apiReq(`/api/meetings/${meeting.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ consentAcknowledged: true }),
  });
  assert.equal(ackRes.status, 200);

  const fakeHtml = Buffer.from("<!doctype html><script>alert(1)</script>");
  const spoofInit = await apiReq(`/api/meetings/${meeting.id}/upload/init`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filename: "evil.wav",
      mimeType: "audio/wav",
      totalBytes: fakeHtml.byteLength,
      chunkSizeBytes: fakeHtml.byteLength,
    }),
  });
  const { upload: spoofUpl } = (await spoofInit.json()) as { upload: { uploadId: string } };
  const spoofChunk = await apiReq(`/api/meetings/${meeting.id}/upload/${spoofUpl.uploadId}/chunks/0`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream", "X-Chunk-Sha256": sha256Hex(fakeHtml) },
    body: new Uint8Array(fakeHtml),
  });
  assert.equal(spoofChunk.status, 200);
  const spoofComplete = await apiReq(`/api/meetings/${meeting.id}/upload/${spoofUpl.uploadId}/complete`, {
    method: "POST",
  });
  assert.equal(spoofComplete.status, 415);
  await apiReq(`/api/meetings/${meeting.id}/upload/${spoofUpl.uploadId}`, { method: "DELETE" });

  // 3. Real chunked upload out of order with checksum mismatch check & resume status.
  const initRes = await apiReq(`/api/meetings/${meeting.id}/upload/init`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filename: "review.wav",
      mimeType: "audio/wav",
      totalBytes: wav.byteLength,
      chunkSizeBytes: chunkSize,
      expectedSha256: fullHash,
    }),
  });
  assert.equal(initRes.status, 201);
  const { upload } = (await initRes.json()) as { upload: { uploadId: string; totalChunks: number } };
  assert.equal(upload.totalChunks, 3);

  const c0 = wav.subarray(0, 1000);
  const c1 = wav.subarray(1000, 2000);
  const c2 = wav.subarray(2000);

  // Bad checksum rejected.
  const badShaRes = await apiReq(`/api/meetings/${meeting.id}/upload/${upload.uploadId}/chunks/2`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream", "X-Chunk-Sha256": "0".repeat(64) },
    body: new Uint8Array(c2),
  });
  assert.equal(badShaRes.status, 400);

  // Upload chunk 2 then chunk 0 (out of order).
  assert.equal(
    (await apiReq(`/api/meetings/${meeting.id}/upload/${upload.uploadId}/chunks/2`, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream", "X-Chunk-Sha256": sha256Hex(c2) },
      body: new Uint8Array(c2),
    })).status,
    200,
  );
  assert.equal(
    (await apiReq(`/api/meetings/${meeting.id}/upload/${upload.uploadId}/chunks/0`, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream", "X-Chunk-Sha256": sha256Hex(c0) },
      body: new Uint8Array(c0),
    })).status,
    200,
  );

  // Resume check sees chunk 1 missing.
  const statusRes = await apiReq(`/api/meetings/${meeting.id}/upload/${upload.uploadId}`);
  const statusBody = (await statusRes.json()) as { upload: { missingChunks: number[]; receivedChunks: number[] } };
  assert.deepEqual(statusBody.upload.receivedChunks, [0, 2]);
  assert.deepEqual(statusBody.upload.missingChunks, [1]);

  // Upload missing chunk 1 and complete.
  assert.equal(
    (await apiReq(`/api/meetings/${meeting.id}/upload/${upload.uploadId}/chunks/1`, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream", "X-Chunk-Sha256": sha256Hex(c1) },
      body: new Uint8Array(c1),
    })).status,
    200,
  );
  const completeRes = await apiReq(`/api/meetings/${meeting.id}/upload/${upload.uploadId}/complete`, {
    method: "POST",
  });
  assert.equal(completeRes.status, 200);
  const completed = (await completeRes.json()) as {
    meeting: { status: string; audioBytes: number; audioSha256: string; hasAudio: boolean };
  };
  assert.equal(completed.meeting.status, "ready");
  assert.equal(completed.meeting.audioBytes, wav.byteLength);
  assert.equal(completed.meeting.audioSha256, fullHash);

  const meetingDir = path.join(tmpDataDir, "meetings", USER_A, meeting.id);
  assert.ok(fs.existsSync(path.join(meetingDir, "audio.wav")));
  assert.equal(fs.existsSync(path.join(meetingDir, "staging", upload.uploadId)), false);

  // 4. Same-origin Accept-Ranges audio streaming + cross-user isolation.
  const fullAudioRes = await apiReq(`/api/meetings/${meeting.id}/audio`);
  assert.equal(fullAudioRes.status, 200);
  assert.equal(fullAudioRes.headers.get("accept-ranges"), "bytes");
  assert.equal(fullAudioRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(Buffer.from(await fullAudioRes.arrayBuffer()).equals(wav), true);

  const rangeRes = await apiReq(`/api/meetings/${meeting.id}/audio`, {
    headers: { Range: "bytes=44-143" },
  });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get("content-range"), `bytes 44-143/${wav.byteLength}`);
  assert.equal(Buffer.from(await rangeRes.arrayBuffer()).equals(wav.subarray(44, 144)), true);

  const suffixRes = await apiReq(`/api/meetings/${meeting.id}/audio`, {
    headers: { Range: "bytes=-32" },
  });
  assert.equal(suffixRes.status, 206);
  assert.equal(Buffer.from(await suffixRes.arrayBuffer()).equals(wav.subarray(wav.byteLength - 32)), true);

  const invalidRangeRes = await apiReq(`/api/meetings/${meeting.id}/audio`, {
    headers: { Range: `bytes=${wav.byteLength + 10}-` },
  });
  assert.equal(invalidRangeRes.status, 416);

  // Cross-user isolation.
  assert.equal((await apiReq(`/api/meetings/${meeting.id}/audio`, {}, USER_B)).status, 404);
  assert.equal((await apiReq(`/api/meetings/${meeting.id}`, {}, USER_B)).status, 404);

  // 5. Transcribe with mock Deepgram adapter (also check error secret redaction).
  const secretLeak = `dg-leak-${crypto.randomBytes(6).toString("hex")}`;
  await apiReq("/api/meetings/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      activeProvider: "deepgram",
      providers: { deepgram: { apiKey: secretLeak } },
    }),
  });
  mockFetchImpl = async () =>
    new Response(`unauthorized Token ${secretLeak}`, { status: 401 });
  const errTransRes = await apiReq(`/api/meetings/${meeting.id}/transcribe`, { method: "POST" });
  assert.equal(errTransRes.status, 502);
  const errText = await errTransRes.text();
  assert.equal(errText.includes(secretLeak), false);

  mockFetchImpl = async () => {
    throw new Error(`socket reset while sending key=${secretLeak}`);
  };
  const netErrRes = await apiReq(`/api/meetings/${meeting.id}/transcribe`, { method: "POST" });
  assert.equal(netErrRes.status, 502);
  const netErrText = await netErrRes.text();
  assert.equal(netErrText.includes(secretLeak), false);
  const persistedErr = db
    .prepare(`SELECT error_message FROM meetings WHERE id = ?`)
    .get(meeting.id) as { error_message: string | null };
  assert.equal((persistedErr.error_message ?? "").includes(secretLeak), false);

  mockFetchImpl = async () =>
    new Response(
      JSON.stringify({
        metadata: { duration: 60 },
        results: {
          utterances: [
            { speaker: 0, start: 0, end: 18, transcript: "We decided to adopt chunked streaming upload for Phase 1." },
            { speaker: 1, start: 19, end: 42, transcript: "Action item: urgent blocker, I will follow up on the CSP media-src header by Friday." },
            { speaker: 0, start: 43, end: 60, transcript: "决定本周内完成 ADR 归档并跟进测试。" },
          ],
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );

  const transRes = await apiReq(`/api/meetings/${meeting.id}/transcribe`, { method: "POST" });
  assert.equal(transRes.status, 200);
  const transcribed = (await transRes.json()) as {
    meeting: { status: string; speakers: Array<{ id: string; label: string }>; segments: unknown[] };
  };
  assert.equal(transcribed.meeting.status, "transcribed");
  assert.equal(transcribed.meeting.speakers.length, 2);
  assert.equal(transcribed.meeting.segments.length, 3);

  // 6. Speaker rename updates speaker labels cleanly.
  const renameRes = await apiReq(`/api/meetings/${meeting.id}/speakers/speaker_0`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ label: "Alice" }),
  });
  assert.equal(renameRes.status, 200);
  const renamed = (await renameRes.json()) as { meeting: { speakers: Array<{ id: string; label: string }> } };
  assert.equal(renamed.meeting.speakers.find((s) => s.id === "speaker_0")?.label, "Alice");

  // 7. Structured analysis & Markdown export.
  const analyzeRes = await apiReq(`/api/meetings/${meeting.id}/analyze`, { method: "POST" });
  assert.equal(analyzeRes.status, 200);
  const analyzed = (await analyzeRes.json()) as {
    analysis: {
      summary: string;
      decisions: Array<{ id: string }>;
      actionItems: Array<{ id: string; priority: string; ownerLabel: string | null }>;
      speakerStats: Array<{ label: string }>;
    };
  };
  assert.ok(analyzed.analysis.summary.includes("Q4 Architecture Review"));
  assert.ok(analyzed.analysis.decisions.length >= 2);
  assert.ok(analyzed.analysis.actionItems.length >= 2);
  assert.equal(analyzed.analysis.actionItems[0]?.priority, "high");
  assert.ok(analyzed.analysis.speakerStats.some((s) => s.label === "Alice"));

  const mdRes = await apiReq(`/api/meetings/${meeting.id}/export/markdown`);
  assert.equal(mdRes.status, 200);
  const mdBody = (await mdRes.json()) as { filename: string; markdown: string };
  assert.ok(mdBody.filename.endsWith(".md"));
  assert.match(mdBody.markdown, /^# Q4 Architecture Review/m);
  assert.match(mdBody.markdown, /## Decisions/);
  assert.match(mdBody.markdown, /## Action Items/);
  assert.match(mdBody.markdown, /\*\*\[00:00\] Alice:\*\*/);
  assert.equal(mdBody.markdown.includes(secretLeak), false);
  assert.equal(mdBody.markdown.includes(tmpDataDir), false);

  // 8. Promote-to-Plan fails closed without explicit confirmation.
  const firstActionId = analyzed.analysis.actionItems[0]!.id;
  const unconfirmedPromote = await apiReq(`/api/meetings/${meeting.id}/promote-to-plan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ actionItemId: firstActionId, confirmed: false }),
  });
  assert.equal(unconfirmedPromote.status, 400);
  assert.equal(((await unconfirmedPromote.json()) as { code: string }).code, "confirmation_required");

  const confirmedPromote = await apiReq(`/api/meetings/${meeting.id}/promote-to-plan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      actionItemId: firstActionId,
      confirmed: true,
      projectId: "proj-1",
      mode: "inbox",
    }),
  });
  assert.equal(confirmedPromote.status, 200);
  const promoted = (await confirmedPromote.json()) as {
    payload: { intakeEndpoint: string; source: { meetingId: string; kind: string } };
  };
  assert.equal(promoted.payload.intakeEndpoint, "/api/projects/proj-1/pm/chat-intake");
  assert.equal(promoted.payload.source.kind, "meeting");
  assert.equal(promoted.payload.source.meetingId, meeting.id);

  // 9. Vault export strictly excludes meeting records, transcripts, keys, and audio.
  const vaultExport = exportVaultBundle(USER_A, { dataDir: tmpDataDir });
  const vaultJson = JSON.stringify(vaultExport);
  assert.equal(vaultJson.includes(meeting.id), false);
  assert.equal(vaultJson.includes("Q4 Architecture Review"), false);
  assert.equal(vaultJson.includes(secretLeak), false);
  assert.equal(vaultJson.includes("audio.wav"), false);

  // 10. One-click hard delete removes both disk directory and DB rows.
  const delRes = await apiReq(`/api/meetings/${meeting.id}`, { method: "DELETE" });
  assert.equal(delRes.status, 200);
  const delBody = (await delRes.json()) as { ok: boolean; diskRemoved: boolean; bytesFreed: number };
  assert.equal(delBody.ok, true);
  assert.equal(delBody.diskRemoved, true);
  assert.ok(delBody.bytesFreed >= wav.byteLength);
  assert.equal(fs.existsSync(meetingDir), false);
  assert.equal((await apiReq(`/api/meetings/${meeting.id}`)).status, 404);
  const segCount = db
    .prepare(`SELECT COUNT(*) AS count FROM meeting_segments WHERE meeting_id = ?`)
    .get(meeting.id) as { count: number };
  assert.equal(segCount.count, 0);
});

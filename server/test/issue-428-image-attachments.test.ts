import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";
import express from "express";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-issue428-"));
const dataDir = path.join(tempRoot, "data");
const workspaceDir = path.join(tempRoot, "workspace");
const uploadDir = path.join(tempRoot, "uploads");
const claudeHome = path.join(tempRoot, "claude-home");
const unverifiedDir = path.join(tempRoot, "unverified-workspace");
for (const dir of [dataDir, workspaceDir, uploadDir, claudeHome, unverifiedDir]) {
  fs.mkdirSync(dir, { recursive: true });
}

const pngBytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const pngBase64 = pngBytes.toString("base64");
const workspacePng = path.join(workspaceDir, "pixel.png");
const uploadPng = path.join(uploadDir, "pixel.png");
const unverifiedPng = path.join(unverifiedDir, "pixel.png");
for (const file of [workspacePng, uploadPng, unverifiedPng]) {
  fs.writeFileSync(file, pngBytes);
}

process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "issue-428-test-secret";

const here = path.dirname(fileURLToPath(import.meta.url));
const acpFixture = path.resolve(here, "../../scripts/fixtures/acp/agent-fixture.mjs");
const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const scope = await import("../src/hostPathScope.js");
const { resolveSessionAttachments } = await import("../src/sessions/inputAttachments.js");
const {
  ImageAttachmentError,
  MAX_CLAUDE_IMAGE_BYTES,
  hasReliableLocalFileIdentity,
  pinnedRemoteImageReadCommand,
  prepareImagePayloads,
} = await import("../src/sessions/imagePayload.js");
const { parseClaudeTranscript } = await import("../src/claude/transcript.js");
const {
  applyLocalAgyTranscriptLine,
  createLocalAgyTranscriptState,
} = await import("../src/sessions/localAgyTranscript.js");
const {
  activeLocalClaudeTurns,
  buildClaudeStreamInput,
  closeAllLocalClaudeResumeTurns,
  LocalClaudeResumeError,
  sendLocalClaudeResumeMessage,
} = await import("../src/providers/claude/localResume.js");
const {
  LocalAgyResumeError,
  sendLocalAgyResumeMessage,
} = await import("../src/providers/agy/localResume.js");
const acp = await import("../src/providers/acp.js");
const { providerCapabilityDescriptor } = await import("../src/providers.js");
const { claudeResumeRouter } = await import("../src/routes/claudeResume.js");
const { agyRouter } = await import("../src/routes/agy.js");
const { runRemoteAsync } = await import("../src/rpc/host-remote-exec.js");
const {
  inspectWindowsPinnedImageReader,
  prewarmWindowsPinnedImageReader,
  windowsPinnedImageReaderCommand,
} = await import("../src/windowsPinnedImageReader.js");

const user = db.createUser({
  id: "user-428",
  username: "tester-428",
  passwordHash: auth.hashPassword("secret-428"),
  role: "admin",
});
const host = db.insertHost(user.id, "host-428", {
  name: "Local 428",
  kind: "local",
  claudeHome,
  enabled: true,
});
const otherHost = db.insertHost(user.id, "host-428-other", {
  name: "Other 428",
  kind: "local",
  enabled: true,
});
const workspace = db.insertWorkspace({
  id: "workspace-428",
  userId: user.id,
  projectId: null,
  hostId: host.id,
  cwd: workspaceDir,
  branch: null,
  kind: "checkout",
  parentWorkspaceId: null,
});
scope.ensureLocalWorkspaceMappingVerified(user.id, host, workspace);
const unverifiedWorkspace = db.insertWorkspace({
  id: "workspace-428-unverified",
  userId: user.id,
  projectId: null,
  hostId: host.id,
  cwd: unverifiedDir,
  branch: null,
  kind: "checkout",
  parentWorkspaceId: null,
});
const uploadRef = db.ensureMediaRef({
  userId: user.id,
  hostId: host.id,
  path: uploadPng,
  kind: "image",
  mime: "image/png",
  name: "pixel.png",
  size: pngBytes.length,
});
db.setUserClaudeResumeMode(user.id, "turn-resume");

const claudeNativeId = crypto.randomUUID();
const claudeProjectDir = path.join(claudeHome, "projects", "fixture-project");
fs.mkdirSync(claudeProjectDir, { recursive: true });
const claudeTranscriptFile = path.join(claudeProjectDir, `${claudeNativeId}.jsonl`);
fs.writeFileSync(
  claudeTranscriptFile,
  `${JSON.stringify({
    type: "user",
    uuid: "fixture-user-428",
    timestamp: new Date().toISOString(),
    message: { role: "user", content: [{ type: "text", text: "fixture resume" }] },
  })}\n`,
);
const old = new Date(Date.now() - 60_000);
fs.utimesSync(claudeTranscriptFile, old, old);

const claudeRouteCapture = path.join(tempRoot, "claude-route-capture.txt");
const claudeRouteFixture = path.join(here, "../../scripts/fixtures/claude-route-capture.mjs");
const claudeRouteBin =
  process.platform === "win32"
    ? path.join(tempRoot, "claude-route-fixture.cmd")
    : path.join(tempRoot, "claude-route-fixture.sh");
fs.writeFileSync(
  claudeRouteBin,
  process.platform === "win32"
    ? `@echo off\r\n"${process.execPath}" "${claudeRouteFixture}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${claudeRouteFixture}" "$@"\n`,
  process.platform === "win32" ? undefined : { mode: 0o755 },
);
host.config.claudeBin = claudeRouteBin;
db.updateHost(user.id, host.id, host.config);

const routeApp = express();
routeApp.use(express.json());
routeApp.use((req, _res, next) => {
  const cookies: Record<string, string> = {};
  for (const part of String(req.headers.cookie ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0) cookies[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  (req as { cookies?: Record<string, string> }).cookies = cookies;
  next();
});
routeApp.use("/api/hosts", claudeResumeRouter);
routeApp.use("/api/hosts", agyRouter);
const routeServer = await new Promise<import("node:http").Server>((resolve) => {
  const server = routeApp.listen(0, "127.0.0.1", () => resolve(server));
});
const routePort = (routeServer.address() as { port: number }).port;
const routeBaseUrl = `http://127.0.0.1:${routePort}`;
const routeCookie = `ch_session=${auth.createSessionToken(user.id)}`;

async function postRoute(pathname: string, body: unknown) {
  const response = await fetch(`${routeBaseUrl}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: routeCookie },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

function pinnedRemoteReadResult(root: string, target: string, data: Buffer) {
  const encodePath = (value: string) =>
    value ? Buffer.from(value, "utf8").toString("base64") : "-";
  return {
    ok: true,
    stdout: [
      "SOVREL_IMAGE_READ_V1",
      encodePath(root),
      encodePath(target),
      data.toString("base64"),
      "",
    ].join("\n"),
    stderr: "",
    code: 0,
    timedOut: false,
  };
}

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 42800;
  killed = false;
  written = "";

  constructor() {
    super();
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk: string) => {
      this.written += chunk;
    });
  }

  kill(): boolean {
    this.killed = true;
    return true;
  }
}

function imageAttachment(filePath = workspacePng, mediaToken = "issue-428-token") {
  return {
    name: "pixel.png",
    mimeHint: "image/png",
    bytesHint: pngBytes.length,
    path: filePath,
    media: {
      kind: "image" as const,
      url: `/api/hosts/${host.id}/media?media=${mediaToken}`,
      media: mediaToken,
      mime: "image/png",
      name: "pixel.png",
      bytes: pngBytes.length,
    },
  };
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

after(() => {
  acp.closeAllAcpSessions();
  closeAllLocalClaudeResumeTurns();
  routeServer.closeAllConnections?.();
  routeServer.close();
  try {
    db.db.close();
  } catch {
    // ignore test teardown
  }
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    // ignore cleanup contention on Windows
  }
});

test("Claude local resume sends verified image blocks through stream-json and records media", async () => {
  const child = new FakeChild();
  let args: readonly string[] = [];
  const nativeId = crypto.randomUUID();
  try {
    const result = await sendLocalClaudeResumeMessage({
      userId: user.id,
      host,
      sessionId: nativeId,
      newSession: true,
      text: "describe this",
      images: [imageAttachment()],
      binaryOverride: "claude",
      spawnFn: (_command, spawnArgs) => {
        args = spawnArgs;
        return child as unknown as import("node:child_process").ChildProcessWithoutNullStreams;
      },
      spawnGraceMs: 15,
    });
    assert.equal(result.ok, true);
    assert.ok(args.includes("--input-format"));
    assert.equal(args[args.indexOf("--input-format") + 1], "stream-json");

    const payload = JSON.parse(child.written.trim()) as {
      type: string;
      message: { role: string; content: Array<Record<string, unknown>> };
    };
    assert.equal(payload.type, "user");
    assert.equal(payload.message.role, "user");
    assert.deepEqual(payload.message.content[0], { type: "text", text: "describe this" });
    assert.deepEqual(payload.message.content[1], {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: pngBase64 },
    });
    const active = activeLocalClaudeTurns.get(nativeId);
    assert.equal(active?.turn.items[0]?.media[0]?.media, "issue-428-token");
    assert.match(active?.turn.items[0]?.media[0]?.url ?? "", /media=issue-428-token/);
  } finally {
    closeAllLocalClaudeResumeTurns();
  }
});

test("Claude local resume rejects an invalid image before spawning", async () => {
  const badPath = path.join(tempRoot, "not-an-image.png");
  fs.writeFileSync(badPath, "not an image");
  let spawned = false;
  await assert.rejects(
    () =>
      sendLocalClaudeResumeMessage({
        userId: user.id,
        host,
        sessionId: crypto.randomUUID(),
        newSession: true,
        text: "look",
        images: [imageAttachment(badPath)],
        binaryOverride: "claude",
        spawnFn: () => {
          spawned = true;
          throw new Error("must not spawn");
        },
      }),
    (error: unknown) =>
      error instanceof LocalClaudeResumeError &&
      error.status === 415 &&
      error.code === "unsupported_media_type",
  );
  assert.equal(spawned, false);
});

test("Claude transcript keeps embedded image blocks visible as safe media", () => {
  const line = JSON.stringify({
    type: "user",
    uuid: "claude-user-428",
    timestamp: "2026-12-21T00:00:00.000Z",
    message: {
      role: "user",
      content: [
        { type: "text", text: "describe" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: pngBase64 } },
      ],
    },
  });
  const parsed = parseClaudeTranscript(`${line}\n`, "00000000-0000-4000-8000-000000000428", 1, 10);
  const item = parsed.turns[0]?.items[0];
  assert.equal(item?.text, "describe");
  assert.equal(item?.media.length, 1);
  assert.equal(item?.media[0]?.mime, "image/png");
  assert.equal(item?.media[0]?.bytes, pngBytes.length);
  assert.match(item?.media[0]?.url ?? "", /^data:image\/png;base64,/);
});

test("AGY ACP sends image blocks, records media, and exposes session capability", async () => {
  const promptLog = path.join(tempRoot, "acp-image-prompts.jsonl");
  let state: Awaited<ReturnType<typeof acp.createAcpSession>> | null = null;
  try {
    state = await acp.createAcpSession(user.id, host, workspaceDir, {
      command: process.execPath,
      args: [acpFixture, "--image-input", "--prompt-log", promptLog],
    });
    assert.equal(
      providerCapabilityDescriptor(host, "agy", { sessionId: state.canonicalId })
        .capabilities.imageInput,
      "supported",
    );
    const media = imageAttachment().media;
    await acp.startAcpPrompt(user.id, host.id, state.canonicalId, "inspect this", {
      images: [{ mimeType: "image/png", data: pngBase64, media }],
    });
    await waitFor(() => fs.existsSync(promptLog), "ACP prompt log");
    const logged = JSON.parse(fs.readFileSync(promptLog, "utf8").trim().split(/\r?\n/)[0]!) as {
      prompt: Array<Record<string, unknown>>;
    };
    assert.deepEqual(logged.prompt, [
      { type: "text", text: "inspect this" },
      { type: "image", mimeType: "image/png", data: pngBase64 },
    ]);
    const snapshot = acp.acpSessionSnapshot(state);
    const userItem = snapshot.turns[0]?.items.find((entry) => entry.type === "userMessage");
    assert.equal(userItem?.media[0]?.media, "issue-428-token");
  } finally {
    acp.closeAllAcpSessions();
  }
});

test("ACP rejects images unless initialize advertises image prompt support", async () => {
  let state: Awaited<ReturnType<typeof acp.createAcpSession>> | null = null;
  try {
    state = await acp.createAcpSession(user.id, host, workspaceDir, {
      command: process.execPath,
      args: [acpFixture],
    });
    assert.equal(
      providerCapabilityDescriptor(host, "agy", { sessionId: state.canonicalId })
        .capabilities.imageInput,
      "unsupported",
    );
    await assert.rejects(
      () =>
        acp.startAcpPrompt(user.id, host.id, state!.canonicalId, "inspect", {
          images: [{ mimeType: "image/png", data: pngBase64, media: imageAttachment().media }],
        }),
      (error: unknown) =>
        error instanceof acp.AcpProviderError &&
        error.status === 409 &&
        error.code === "image_input_unsupported",
    );
    assert.equal(acp.acpSessionSnapshot(state).turns.length, 0);
  } finally {
    acp.closeAllAcpSessions();
  }
});

test("AGY capability is unknown at host scope and unsupported for native/agent modes", () => {
  assert.equal(providerCapabilityDescriptor(host, "agy").capabilities.imageInput, "unknown");
  assert.equal(
    providerCapabilityDescriptor(host, "agy", { sessionId: "agy:missing-session" })
      .capabilities.imageInput,
    "unsupported",
  );
  const agentHost = {
    id: "agent-428",
    userId: user.id,
    config: { name: "Agent 428", kind: "agent" as const, providers: ["agy"], enabled: true },
    createdAt: 1,
    updatedAt: 1,
  };
  assert.equal(
    providerCapabilityDescriptor(agentHost, "agy", { sessionId: "agy:native" }).capabilities
      .imageInput,
    "unsupported",
  );
});

test("native AGY resume fails before spawn when images are attached", async () => {
  let spawned = false;
  await assert.rejects(
    () =>
      sendLocalAgyResumeMessage({
        userId: user.id,
        host,
        conversationId: crypto.randomUUID(),
        text: "inspect",
        images: [imageAttachment()],
        spawnFn: () => {
          spawned = true;
          throw new Error("must not spawn");
        },
      }),
    (error: unknown) =>
      error instanceof LocalAgyResumeError &&
      error.status === 409 &&
      error.code === "image_input_unsupported",
  );
  assert.equal(spawned, false);
});

test("AGY transcript projects inline image media on user messages", () => {
  const state = createLocalAgyTranscriptState("conversation-428");
  const result = applyLocalAgyTranscriptLine(
    state,
    JSON.stringify({
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: Date.now(),
      content: [
        { type: "text", text: "inspect" },
        { type: "image", mimeType: "image/png", data: pngBase64 },
      ],
    }),
  );
  assert.equal(result.parsed, true);
  assert.equal(state.turns[0]?.items[0]?.media[0]?.mime, "image/png");
  assert.match(state.turns[0]?.items[0]?.media[0]?.url ?? "", /^data:image\/png;base64,/);
});

test("attachment resolution preserves token ownership and verified workspace scope", async () => {
  const resolved = await resolveSessionAttachments(
    { attachments: [{ type: "localImage", media: uploadRef.token }] },
    user.id,
    host,
  );
  assert.equal(resolved.error, null);
  assert.equal(resolved.images.length, 1);
  assert.equal(resolved.images[0]?.media.media, uploadRef.token);
  assert.equal(resolved.images[0]?.media.path, undefined);
  assert.equal(resolved.items[0]?.type, "localImage");

  const wrongHost = await resolveSessionAttachments(
    { attachments: [{ type: "localImage", media: uploadRef.token }] },
    user.id,
    otherHost,
  );
  assert.equal(wrongHost.error?.status, 404);
  assert.equal(wrongHost.error?.code, "media_not_found");

  const crossHostWorkspace = await resolveSessionAttachments(
    { attachments: [{ type: "localImage", path: workspacePng, workspaceId: workspace.id }] },
    user.id,
    otherHost,
  );
  assert.equal(crossHostWorkspace.error?.status, 403);
  assert.equal(crossHostWorkspace.error?.code, "path_outside_scope");

  const unverified = await resolveSessionAttachments(
    {
      attachments: [
        { type: "localImage", path: unverifiedPng, workspaceId: unverifiedWorkspace.id },
      ],
    },
    user.id,
    host,
  );
  assert.equal(unverified.error?.status, 409);
  assert.equal(unverified.error?.code, "path_unverified");

  const remoteImageForProvider = await resolveSessionAttachments(
    { attachments: [{ type: "image", url: "https://example.com/image.png" }] },
    user.id,
    host,
    { allowRemoteImageUrl: false },
  );
  assert.equal(remoteImageForProvider.error?.status, 400);
  assert.equal(remoteImageForProvider.error?.code, "media_token_required");

  const unknown = await resolveSessionAttachments(
    { attachments: [{ type: "mystery" }] },
    user.id,
    host,
  );
  assert.equal(unknown.error?.status, 400);
  assert.equal(unknown.error?.code, "unsupported_attachment");
});

test("verified workspace image reads reject a directory-link swap after resolution", async () => {
  const assetsDir = path.join(workspaceDir, "swap-assets");
  const outsideDir = path.join(tempRoot, "swap-outside");
  const insideFile = path.join(assetsDir, "pixel.png");
  fs.mkdirSync(assetsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(insideFile, pngBytes);
  fs.writeFileSync(path.join(outsideDir, "pixel.png"), pngBytes);

  const resolved = await resolveSessionAttachments(
    { attachments: [{ type: "localImage", path: insideFile, workspaceId: workspace.id }] },
    user.id,
    host,
  );
  assert.equal(resolved.error, null);
  assert.equal(resolved.images.length, 1);
  assert.ok(resolved.images[0]?.readScope);

  fs.rmSync(assetsDir, { recursive: true, force: true });
  fs.symlinkSync(
    outsideDir,
    assetsDir,
    process.platform === "win32" ? "junction" : "dir",
  );
  try {
    await assert.rejects(
      () => prepareImagePayloads(host, resolved.images, "claude"),
      (error: unknown) =>
        error instanceof ImageAttachmentError &&
        error.status === 409 &&
        error.code === "media_unreadable",
    );
  } finally {
    fs.rmSync(assetsDir, { recursive: true, force: true });
  }
});

test("pinned local reads fail closed when dev or ino identity is unreliable", () => {
  assert.equal(hasReliableLocalFileIdentity({ dev: 1n, ino: 2n }), true);
  assert.equal(hasReliableLocalFileIdentity({ dev: 0n, ino: 2n }), false);
  assert.equal(hasReliableLocalFileIdentity({ dev: 1n, ino: 0n }), false);
  assert.equal(hasReliableLocalFileIdentity({ dev: 0n, ino: 0n }), false);
});

test("local-artifact image reads reject a directory-link swap after resolution", async () => {
  const artifactRoot = path.join(dataDir, "uploads", "trusted-artifacts");
  const artifactAssets = path.join(artifactRoot, "swap-assets");
  const outsideDir = path.join(tempRoot, "artifact-swap-outside");
  const insideFile = path.join(artifactAssets, "pixel.png");
  fs.mkdirSync(artifactAssets, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(insideFile, pngBytes);
  fs.writeFileSync(path.join(outsideDir, "pixel.png"), pngBytes);
  const ref = db.ensureMediaRef({
    userId: user.id,
    hostId: host.id,
    scope: "local-artifact",
    path: insideFile,
    kind: "image",
    mime: "image/png",
    name: "pixel.png",
    size: pngBytes.length,
  });
  const resolved = await resolveSessionAttachments(
    { attachments: [{ type: "localImage", media: ref.token }] },
    user.id,
    host,
  );
  assert.equal(resolved.error, null);
  assert.ok(resolved.images[0]?.readScope);
  const safe = await prepareImagePayloads(host, resolved.images, "claude");
  assert.equal(safe[0]?.base64, pngBase64);

  fs.rmSync(artifactAssets, { recursive: true, force: true });
  fs.symlinkSync(
    outsideDir,
    artifactAssets,
    process.platform === "win32" ? "junction" : "dir",
  );
  try {
    await assert.rejects(
      () => prepareImagePayloads(host, resolved.images, "claude"),
      (error: unknown) =>
        error instanceof ImageAttachmentError &&
        error.status === 409 &&
        error.code === "media_unreadable",
    );
  } finally {
    fs.rmSync(artifactAssets, { recursive: true, force: true });
  }
});

test(
  "Windows native pinned reader compiles, receives strict arguments, and rejects reparse links",
  { skip: process.platform !== "win32" },
  async () => {
    const root = path.join(tempRoot, "native-reader-root");
    const nested = path.join(root, "资源-目录");
    const target = path.join(nested, "图像.png");
    const outsideDir = path.join(tempRoot, "native-reader-outside");
    fs.mkdirSync(nested, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(target, pngBytes);
    fs.writeFileSync(path.join(outsideDir, "pixel.png"), Buffer.concat([pngBytes, Buffer.from("outside")]));

    let compiles = 0;
    const helperOptions = {
      dataDir: path.join(tempRoot, "native helper cache with spaces"),
      onCompile: () => {
        compiles += 1;
      },
    };
    let eventLoopTicks = 0;
    const ticker = setInterval(() => {
      eventLoopTicks += 1;
    }, 1);
    const [executable, sharedPrewarm] = await Promise.all([
      prewarmWindowsPinnedImageReader(helperOptions),
      prewarmWindowsPinnedImageReader(helperOptions),
    ]);
    clearInterval(ticker);
    assert.ok(eventLoopTicks > 0, "prewarm must not block the Node event loop");
    assert.equal(sharedPrewarm, executable);
    assert.equal(fs.existsSync(executable), true);
    assert.equal(compiles, 1);
    const inspection = await inspectWindowsPinnedImageReader(helperOptions);
    assert.ok(inspection);
    assert.equal(inspection.executablePath, executable);
    assert.equal(
      crypto.createHash("sha256").update(fs.readFileSync(executable)).digest("hex"),
      inspection.artifactSha256,
    );
    const persistedManifest = JSON.parse(
      fs.readFileSync(inspection.manifestPath, "utf8"),
    ) as { artifactSha256: string; sourceSha256: string };
    assert.equal(persistedManifest.artifactSha256, inspection.artifactSha256);
    assert.equal(persistedManifest.sourceSha256, inspection.sourceSha256);

    const command = await windowsPinnedImageReaderCommand(root, target, 1024, {
      ...helperOptions,
      cscPath: path.join(tempRoot, "compiler-must-not-run-inline.exe"),
    });
    assert.equal(compiles, 1);
    assert.equal(fs.existsSync(command[0] ?? ""), true);
    assert.deepEqual(command.slice(1), [root, target, "1024"]);
    const valid = await runRemoteAsync(
      { name: "Windows native reader fixture", kind: "local" },
      command,
      15_000,
      10,
      undefined,
      { stdoutLimitBytes: 8192, failOnStdoutOverflow: true },
    );
    assert.equal(valid.ok, true);
    const validLines = valid.stdout.split(/\r?\n/);
    assert.equal(validLines[0], "SOVREL_IMAGE_READ_V1");
    assert.equal(
      Buffer.from(validLines.slice(3).join(""), "base64").equals(pngBytes),
      true,
    );
    const largeTarget = path.join(nested, "大图.png");
    const largeBytes = Buffer.alloc(MAX_CLAUDE_IMAGE_BYTES);
    pngBytes.copy(largeBytes);
    fs.writeFileSync(largeTarget, largeBytes);
    const largeCommand = await windowsPinnedImageReaderCommand(
      root,
      largeTarget,
      MAX_CLAUDE_IMAGE_BYTES,
      helperOptions,
    );
    const large = await runRemoteAsync(
      { name: "Windows native reader fixture", kind: "local" },
      largeCommand,
      15_000,
      10,
      undefined,
      {
        stdoutLimitBytes: 4 * Math.ceil(MAX_CLAUDE_IMAGE_BYTES / 3) + 64 * 1024,
        failOnStdoutOverflow: true,
      },
    );
    assert.equal(large.ok, true);
    assert.equal(large.stdoutOverflow, undefined);
    assert.equal(
      Buffer.from(large.stdout.split(/\r?\n/).slice(3).join(""), "base64").byteLength,
      MAX_CLAUDE_IMAGE_BYTES,
    );

    const escapeLink = path.join(root, "escape");
    fs.symlinkSync(outsideDir, escapeLink, "junction");
    const escapedCommand = await windowsPinnedImageReaderCommand(
      root,
      path.join(escapeLink, "pixel.png"),
      1024,
      helperOptions,
    );
    try {
      const escaped = await runRemoteAsync(
        { name: "Windows native reader fixture", kind: "local" },
        escapedCommand,
        15_000,
        10,
        undefined,
        { stdoutLimitBytes: 8192, failOnStdoutOverflow: true },
      );
      assert.equal(escaped.ok, false);
      assert.equal(escaped.code, 7);
      assert.equal(escaped.stdout, "");
      assert.equal(escaped.stderr, "");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }

    fs.appendFileSync(executable, Buffer.from("tampered", "utf8"));
    assert.equal(await inspectWindowsPinnedImageReader(helperOptions), null);
    const rebuilt = await prewarmWindowsPinnedImageReader(helperOptions);
    assert.notEqual(rebuilt, executable);
    assert.equal(compiles, 2);
    const rebuiltInspection = await inspectWindowsPinnedImageReader(helperOptions);
    assert.ok(rebuiltInspection);
    assert.equal(rebuiltInspection.executablePath, rebuilt);
    assert.equal(
      crypto.createHash("sha256").update(fs.readFileSync(rebuilt)).digest("hex"),
      rebuiltInspection.artifactSha256,
    );
  },
);

test(
  "Windows native pinned reader rejects a reparse point in the verified root ancestry",
  { skip: process.platform !== "win32" },
  async () => {
    const anchor = path.join(tempRoot, "native-root-anchor");
    const linkedParent = path.join(anchor, "parent");
    const parkedParent = path.join(anchor, "parked-parent");
    const outsideParent = path.join(tempRoot, "native-root-outside");
    const realRoot = path.join(linkedParent, "repo");
    const escapedRoot = path.join(outsideParent, "repo");
    fs.mkdirSync(realRoot, { recursive: true });
    fs.mkdirSync(escapedRoot, { recursive: true });
    fs.writeFileSync(path.join(realRoot, "pixel.png"), pngBytes);
    fs.writeFileSync(
      path.join(escapedRoot, "pixel.png"),
      Buffer.concat([pngBytes, Buffer.from("outside")]),
    );
    const command = await windowsPinnedImageReaderCommand(
      realRoot,
      path.join(realRoot, "pixel.png"),
      1024,
    );

    fs.renameSync(linkedParent, parkedParent);
    fs.symlinkSync(outsideParent, linkedParent, "junction");
    try {
      const result = await runRemoteAsync(
        { name: "Windows native ancestor fixture", kind: "local" },
        command,
        15_000,
        10,
        undefined,
        { stdoutLimitBytes: 8192, failOnStdoutOverflow: true },
      );
      assert.equal(result.ok, false);
      assert.equal(result.code, 7);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, "");
    } finally {
      fs.unlinkSync(linkedParent);
      fs.renameSync(parkedParent, linkedParent);
      fs.rmSync(anchor, { recursive: true, force: true });
      fs.rmSync(outsideParent, { recursive: true, force: true });
    }
  },
);

test(
  "Windows native reader prewarm is atomic across concurrent processes",
  { skip: process.platform !== "win32" },
  async () => {
    const helperDataDir = path.join(tempRoot, "native-concurrent-cache");
    const worker = [
      "import { inspectWindowsPinnedImageReader, prewarmWindowsPinnedImageReader } from './server/src/windowsPinnedImageReader.ts';",
      "const dataDir = process.env.SOVREL_HELPER_CACHE_TEST;",
      "const executable = await prewarmWindowsPinnedImageReader({ dataDir });",
      "const inspected = await inspectWindowsPinnedImageReader({ dataDir });",
      "if (!inspected || inspected.executablePath !== executable) process.exit(2);",
      "process.stdout.write(executable);",
    ].join("\n");
    const runWorker = () =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolve) => {
          const child = spawn(
            process.execPath,
            ["--import", "tsx", "--input-type=module", "-e", worker],
            {
              cwd: path.resolve(import.meta.dirname, "../.."),
              env: { ...process.env, SOVREL_HELPER_CACHE_TEST: helperDataDir },
              windowsHide: true,
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (chunk: Buffer) => {
            stdout += chunk.toString("utf8");
          });
          child.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
          });
          child.once("error", () => resolve({ code: null, stdout, stderr }));
          child.once("close", (code) => resolve({ code, stdout, stderr }));
        },
      );

    const results = await Promise.all([runWorker(), runWorker()]);
    for (const result of results) {
      assert.equal(result.code, 0, result.stderr);
      assert.equal(fs.existsSync(result.stdout), true);
    }
    const inspected = await inspectWindowsPinnedImageReader({
      dataDir: helperDataDir,
    });
    assert.ok(inspected);
    assert.equal(
      results.some((result) => result.stdout === inspected.executablePath),
      true,
    );
    assert.equal(
      fs
        .readdirSync(path.dirname(inspected.manifestPath))
        .some((name) => name.includes(".tmp")),
      false,
    );
  },
);

test("local scoped reads never accept outside bytes while parent links alternate", async () => {
  const root = path.join(tempRoot, "alternating-root");
  const activeDir = path.join(root, "active");
  const parkedDir = path.join(root, "parked");
  const outsideDir = path.join(tempRoot, "alternating-outside");
  const insideBytes = pngBytes;
  const outsideBytes = Buffer.concat([pngBytes, Buffer.from("outside-bytes")]);
  fs.mkdirSync(activeDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(activeDir, "pixel.png"), insideBytes);
  fs.writeFileSync(path.join(outsideDir, "pixel.png"), outsideBytes);
  const attachment = {
    ...imageAttachment(path.join(activeDir, "pixel.png"), "alternating-token"),
    readScope: {
      root,
      semantics: {
        platform: process.platform === "win32" ? ("win32" as const) : ("posix" as const),
        caseSensitivity:
          process.platform === "win32" ? ("insensitive" as const) : ("sensitive" as const),
        homePath: null,
      },
    },
  };

  if (process.platform === "win32") {
    const safe = await prepareImagePayloads(host, [attachment], "claude");
    assert.equal(Buffer.from(safe[0]?.base64 ?? "", "base64").equals(insideBytes), true);
    fs.renameSync(activeDir, parkedDir);
    fs.symlinkSync(outsideDir, activeDir, "junction");
    try {
      await assert.rejects(
        () => prepareImagePayloads(host, [attachment], "claude"),
        (error: unknown) =>
          error instanceof ImageAttachmentError &&
          error.status === 409 &&
          error.code === "media_unreadable",
      );
    } finally {
      fs.unlinkSync(activeDir);
      fs.renameSync(parkedDir, activeDir);
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
    return;
  }

  let linked = false;
  let running = true;
  const restoreSafe = () => {
    if (!linked) return;
    fs.unlinkSync(activeDir);
    fs.renameSync(parkedDir, activeDir);
    linked = false;
  };
  const alternate = async () => {
    while (running) {
      if (linked) {
        restoreSafe();
      } else {
        fs.renameSync(activeDir, parkedDir);
        fs.symlinkSync(
          outsideDir,
          activeDir,
          process.platform === "win32" ? "junction" : "dir",
        );
        linked = true;
      }
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  };

  const attacker = alternate();
  try {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        const prepared = await prepareImagePayloads(host, [attachment], "claude");
        assert.equal(Buffer.from(prepared[0]?.base64 ?? "", "base64").equals(insideBytes), true);
      } catch (error) {
        assert.ok(
          error instanceof ImageAttachmentError &&
            ((error.status === 409 && error.code === "media_unreadable") ||
              (error.status === 404 && error.code === "media_not_found")),
        );
      }
    }
  } finally {
    running = false;
    try {
      await attacker;
    } finally {
      restoreSafe();
    }
  }
  const final = await prepareImagePayloads(host, [attachment], "claude");
  assert.equal(Buffer.from(final[0]?.base64 ?? "", "base64").equals(insideBytes), true);
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outsideDir, { recursive: true, force: true });
});

test("SSH image reads validate the opened pinned path against the captured scope", async () => {
  const sshHost = db.insertHost(user.id, "host-428-ssh", {
    name: "SSH 428",
    kind: "ssh",
    sshTarget: "fixture",
    enabled: true,
  });
  const attachment = {
    ...imageAttachment("/srv/repo/pixel.png"),
    readScope: {
      root: "/srv/repo",
      semantics: {
        platform: "posix" as const,
        caseSensitivity: "sensitive" as const,
        homePath: null,
      },
    },
  };

  let command: readonly string[] = [];
  let limits:
    | { stdoutLimitBytes?: number; failOnStdoutOverflow?: boolean }
    | undefined;
  const valid = await prepareImagePayloads(sshHost, [attachment], "claude", {
    runRemoteAsync: async (
      _config,
      args,
      _timeoutMs,
      _connectTimeoutSeconds,
      _signal,
      nextLimits,
    ) => {
      command = args;
      limits = nextLimits;
      return pinnedRemoteReadResult("/srv/repo", "/srv/repo/pixel.png", pngBytes);
    },
  });
  assert.equal(valid[0]?.base64, pngBase64);
  assert.deepEqual(
    command.slice(0, 2),
    pinnedRemoteImageReadCommand("/srv/repo", "/srv/repo/pixel.png", MAX_CLAUDE_IMAGE_BYTES)
      .slice(0, 2),
  );
  assert.equal(command[3], "/srv/repo");
  assert.equal(command[4], "/srv/repo/pixel.png");
  assert.match(command[2] ?? "", /O_NOFOLLOW/);
  assert.match(command[2] ?? "", /dir_fd=/);
  assert.doesNotMatch(command[2] ?? "", /\/proc\/self\/fd/);
  assert.equal(limits?.failOnStdoutOverflow, true);
  assert.ok(
    (limits?.stdoutLimitBytes ?? 0) >
      4 * Math.ceil(MAX_CLAUDE_IMAGE_BYTES / 3) + 32 * 1024,
  );

  await assert.rejects(
    () =>
      prepareImagePayloads(sshHost, [attachment], "claude", {
        runRemoteAsync: async () =>
          pinnedRemoteReadResult("/srv/repo", "/srv/outside/pixel.png", pngBytes),
      }),
    (error: unknown) =>
      error instanceof ImageAttachmentError &&
      error.status === 409 &&
      error.code === "media_unreadable" &&
      !error.message.includes("/srv/"),
  );
  await assert.rejects(
    () =>
      prepareImagePayloads(sshHost, [attachment], "claude", {
        runRemoteAsync: async () =>
          pinnedRemoteReadResult("/srv/replaced", "/srv/replaced/pixel.png", pngBytes),
      }),
    (error: unknown) =>
      error instanceof ImageAttachmentError &&
      error.status === 409 &&
      error.code === "media_unreadable",
  );
  await assert.rejects(
    () =>
      prepareImagePayloads(sshHost, [attachment], "claude", {
        runRemoteAsync: async () => ({
          ok: false,
          stdout: "",
          stdoutOverflow: true,
          stderr: "",
          code: null,
          timedOut: false,
        }),
      }),
    (error: unknown) =>
      error instanceof ImageAttachmentError &&
      error.status === 413 &&
      error.code === "media_too_large",
  );
});

test("Claude image preparation enforces the aggregate 25 MiB budget", async () => {
  const largeFile = path.join(workspaceDir, "five-mib.png");
  const largeImage = Buffer.alloc(MAX_CLAUDE_IMAGE_BYTES);
  pngBytes.copy(largeImage);
  fs.writeFileSync(largeFile, largeImage);
  const attachment = {
    ...imageAttachment(largeFile, "large-token"),
    bytesHint: largeImage.length,
  };

  await assert.rejects(
    () => prepareImagePayloads(host, Array.from({ length: 6 }, () => attachment), "claude"),
    (error: unknown) =>
      error instanceof ImageAttachmentError &&
      error.status === 413 &&
      error.code === "media_too_large",
  );
});

test("runRemoteAsync captures a 5 MiB base64 image and fails explicitly past its byte budget", async () => {
  const config = { name: "local capture fixture", kind: "local" as const };
  const encodedBytes = 4 * Math.ceil(MAX_CLAUDE_IMAGE_BYTES / 3);
  const command = [
    process.execPath,
    "-e",
    `process.stdout.write(Buffer.alloc(${MAX_CLAUDE_IMAGE_BYTES}, 65).toString("base64"))`,
  ];
  const complete = await runRemoteAsync(
    config,
    command,
    15_000,
    10,
    undefined,
    {
      stdoutLimitBytes: encodedBytes + 64 * 1024,
      failOnStdoutOverflow: true,
    },
  );
  assert.equal(complete.ok, true);
  assert.equal(complete.stdoutOverflow, undefined);
  assert.equal(Buffer.byteLength(complete.stdout, "utf8"), encodedBytes);

  const overflow = await runRemoteAsync(
    config,
    command,
    15_000,
    10,
    undefined,
    {
      stdoutLimitBytes: 800_000,
      failOnStdoutOverflow: true,
    },
  );
  assert.equal(overflow.ok, false);
  assert.equal(overflow.stdoutOverflow, true);
  assert.ok(Buffer.byteLength(overflow.stdout, "utf8") <= 800_000);
});

test("runRemoteAsync preserves AbortSignal cancellation alongside stdout limits", async () => {
  const controller = new AbortController();
  const pending = runRemoteAsync(
    { name: "local cancellation fixture", kind: "local" },
    [process.execPath, "-e", "setTimeout(() => {}, 10_000)"],
    15_000,
    10,
    controller.signal,
    { stdoutLimitBytes: 800_000, failOnStdoutOverflow: true },
  );
  setTimeout(() => controller.abort(), 100);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.equal(result.stdoutOverflow, undefined);
});

test("Claude stream input builder keeps text before images and preserves MIME", () => {
  const payload = JSON.parse(
    buildClaudeStreamInput("hello", [
      {
        name: "pixel.png",
        mimeType: "image/png",
        bytes: pngBytes.length,
        base64: pngBase64,
        media: imageAttachment().media,
      },
    ]),
  ) as { message: { content: Array<Record<string, unknown>> } };
  assert.deepEqual(payload.message.content[0], { type: "text", text: "hello" });
  assert.equal(
    (payload.message.content[1] as { source: { media_type: string } }).source.media_type,
    "image/png",
  );
});

test("Claude HTTP route resolves the media token and forwards image blocks", async () => {
  process.env.CLAUDE_ROUTE_CAPTURE = claudeRouteCapture;
  try {
    const response = await postRoute(
      `/api/hosts/${host.id}/sessions/claude:${claudeNativeId}/messages`,
      {
        text: "route describe",
        attachments: [{ type: "localImage", media: uploadRef.token }],
      },
    );
    assert.equal(response.status, 200, JSON.stringify(response.body));
    await waitFor(() => fs.existsSync(claudeRouteCapture), "Claude route capture");
    const payload = JSON.parse(fs.readFileSync(claudeRouteCapture, "utf8").trim()) as {
      message: { content: Array<Record<string, unknown>> };
    };
    assert.deepEqual(payload.message.content[0], { type: "text", text: "route describe" });
    assert.equal(
      (payload.message.content[1] as { source: { media_type: string; data: string } }).source
        .media_type,
      "image/png",
    );
    assert.equal(
      (payload.message.content[1] as { source: { data: string } }).source.data,
      pngBase64,
    );

    const crossHost = await postRoute(
      `/api/hosts/${otherHost.id}/sessions/claude:${claudeNativeId}/messages`,
      {
        text: "wrong host",
        attachments: [{ type: "localImage", media: uploadRef.token }],
      },
    );
    assert.equal(crossHost.status, 404);
    assert.equal(crossHost.body.code, "media_not_found");
  } finally {
    delete process.env.CLAUDE_ROUTE_CAPTURE;
    closeAllLocalClaudeResumeTurns();
    try {
      fs.rmSync(claudeRouteCapture, { force: true });
    } catch {
      // ignore
    }
  }
});

test("AGY HTTP message route forwards images only to an image-capable ACP session", async () => {
  const promptLog = path.join(tempRoot, "acp-route-prompts.jsonl");
  let state: Awaited<ReturnType<typeof acp.createAcpSession>> | null = null;
  try {
    state = await acp.createAcpSession(user.id, host, workspaceDir, {
      command: process.execPath,
      args: [acpFixture, "--image-input", "--prompt-log", promptLog],
    });
    const response = await postRoute(
      `/api/hosts/${host.id}/agy/conversations/${state.acpSessionId}/messages`,
      {
        text: "route inspect",
        attachments: [{ type: "localImage", media: uploadRef.token }],
      },
    );
    assert.equal(response.status, 200, JSON.stringify(response.body));
    await waitFor(() => fs.existsSync(promptLog), "AGY route prompt log");
    const logged = JSON.parse(fs.readFileSync(promptLog, "utf8").trim().split(/\r?\n/)[0]!) as {
      prompt: Array<Record<string, unknown>>;
    };
    assert.deepEqual(logged.prompt[1], {
      type: "image",
      mimeType: "image/png",
      data: pngBase64,
    });
  } finally {
    acp.closeAllAcpSessions();
  }

  const nativeRejected = await postRoute(
    `/api/hosts/${host.id}/agy/conversations/${crypto.randomUUID()}/messages`,
    {
      text: "native inspect",
      attachments: [{ type: "localImage", media: uploadRef.token }],
    },
  );
  assert.equal(nativeRejected.status, 409);
  assert.equal(nativeRejected.body.code, "image_input_unsupported");
});

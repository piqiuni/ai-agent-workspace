import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";
import express from "express";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-issue441-"));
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
process.env.CODEX_HUB_SECRET = "issue-441-test-secret";

const here = path.dirname(fileURLToPath(import.meta.url));
const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const scope = await import("../src/hostPathScope.js");
const { resolveSessionAttachments } = await import("../src/sessions/inputAttachments.js");
const {
  CLAUDE_IMAGE_LIMITS,
  prepareImagePayloads,
} = await import("../src/sessions/imagePayload.js");
const { parseClaudeTranscript } = await import("../src/claude/transcript.js");
const {
  activeLocalClaudeTurns,
  buildClaudeStreamInput,
  closeAllLocalClaudeResumeTurns,
  LocalClaudeResumeError,
  sendLocalClaudeResumeMessage,
} = await import("../src/providers/claude/localResume.js");
const { providerCapabilityDescriptor } = await import("../src/providers.js");
const { claudeResumeRouter } = await import("../src/routes/claudeResume.js");

const user = db.createUser({
  id: "user-441",
  username: "tester-441",
  passwordHash: auth.hashPassword("secret-441"),
  role: "admin",
});
const host = db.insertHost(user.id, "host-441", {
  name: "Local 441",
  kind: "local",
  claudeHome,
  enabled: true,
});
const otherHost = db.insertHost(user.id, "host-441-other", {
  name: "Other 441",
  kind: "local",
  enabled: true,
});
const sshHost = db.insertHost(user.id, "host-441-ssh", {
  name: "SSH 441",
  kind: "ssh",
  sshTarget: "fixture.invalid",
  claudeBin: "/usr/local/bin/claude",
  enabled: true,
});
const workspace = db.insertWorkspace({
  id: "workspace-441",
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
  id: "workspace-441-unverified",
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
    uuid: "fixture-user-441",
    timestamp: new Date().toISOString(),
    message: { role: "user", content: [{ type: "text", text: "fixture resume" }] },
  })}\n`,
);
const old = new Date(Date.now() - 60_000);
fs.utimesSync(claudeTranscriptFile, old, old);

const claudeRouteCapture = path.join(tempRoot, "claude-route-capture.txt");
const claudeRouteFixture = path.resolve(here, "../../scripts/fixtures/claude-route-capture.mjs");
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
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 44100;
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

function imageAttachment(filePath = workspacePng, mediaToken = "issue-441-token") {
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

test("Claude image capability follows actual local turn-resume mode", () => {
  assert.equal(providerCapabilityDescriptor(host, "claude-code").capabilities.imageInput, "supported");
  db.setUserClaudeResumeMode(user.id, "pty-only");
  assert.equal(
    providerCapabilityDescriptor(host, "claude-code").capabilities.imageInput,
    "unsupported",
  );
  db.setUserClaudeResumeMode(user.id, "turn-resume");
  assert.equal(
    providerCapabilityDescriptor(sshHost, "claude-code").capabilities.imageInput,
    "unsupported",
  );
  assert.equal(providerCapabilityDescriptor(host, "codex").capabilities.imageInput, "supported");
  assert.equal(providerCapabilityDescriptor(host, "agy").capabilities.imageInput, "unknown");
});

test("Claude local resume sends ordered multi-image blocks through stream-json", async () => {
  const child = new FakeChild();
  let args: readonly string[] = [];
  const nativeId = crypto.randomUUID();
  try {
    const result = await sendLocalClaudeResumeMessage({
      userId: user.id,
      host,
      sessionId: nativeId,
      newSession: true,
      text: "describe these",
      images: [imageAttachment(), imageAttachment(workspacePng, "issue-441-token-2")],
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
    assert.deepEqual(payload.message.content[0], { type: "text", text: "describe these" });
    for (const index of [1, 2]) {
      assert.deepEqual(payload.message.content[index], {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: pngBase64 },
      });
    }
    const active = activeLocalClaudeTurns.get(nativeId);
    assert.equal(active?.turn.items[0]?.media.length, 2);
    assert.equal(active?.turn.items[0]?.media[0]?.media, "issue-441-token");
    assert.equal(active?.turn.items[0]?.media[1]?.media, "issue-441-token-2");
  } finally {
    closeAllLocalClaudeResumeTurns();
  }
});

test("Claude stream input builder keeps text before image blocks and preserves MIME", () => {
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

test("Claude rejects an invalid image before spawning the CLI", async () => {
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

test("Claude transcript projects verified embedded images for history", () => {
  const line = JSON.stringify({
    type: "user",
    uuid: "claude-user-441",
    timestamp: "2026-12-21T00:00:00.000Z",
    message: {
      role: "user",
      content: [
        { type: "text", text: "describe" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: pngBase64 } },
      ],
    },
  });
  const parsed = parseClaudeTranscript(`${line}\n`, "00000000-0000-4000-8000-000000000441", 1, 10);
  const item = parsed.turns[0]?.items[0];
  assert.equal(item?.text, "describe");
  assert.equal(item?.media.length, 1);
  assert.equal(item?.media[0]?.mime, "image/png");
  assert.equal(item?.media[0]?.bytes, pngBytes.length);
  assert.match(item?.media[0]?.url ?? "", /^data:image\/png;base64,/);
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
  assert.equal((resolved.items[0] as { type?: string } | undefined)?.type, "localImage");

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

  const remoteImageForClaude = await resolveSessionAttachments(
    { attachments: [{ type: "image", url: "https://example.com/image.png" }] },
    user.id,
    host,
    { allowRemoteImageUrl: false },
  );
  assert.equal(remoteImageForClaude.error?.status, 400);
  assert.equal(remoteImageForClaude.error?.code, "media_token_required");
});

test("shared image preparation supports a verified SSH byte seam", async () => {
  const prepared = await prepareImagePayloads(
    sshHost,
    [imageAttachment()],
    CLAUDE_IMAGE_LIMITS,
    { readRemoteBytes: async () => pngBytes },
  );
  assert.equal(prepared.length, 1);
  assert.equal(prepared[0]?.mimeType, "image/png");
  assert.equal(prepared[0]?.base64, pngBase64);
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

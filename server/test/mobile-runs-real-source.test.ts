import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-mobile-runs-source-"));
process.env.CODEX_HUB_DATA = dataDir;

const [
  dbModule,
  userModule,
  hostModule,
  turnModule,
  serviceModule,
  sourceModule,
  readModelModule,
] = await Promise.all([
  import("../src/db.js"),
  import("../src/db/users.js"),
  import("../src/db/hosts.js"),
  import("../src/db/turnActivity.js"),
  import("../src/db/services.js"),
  import("../src/mobile/runs/source.js"),
  import("../src/mobile/runs/readModel.js"),
]);

const NOW = 1_798_120_000_000;
const USER_ID = "mobile-runs-source-user";
const HOST_ID = "mobile-runs-source-host";
const MEDIA_TOKEN = "mediaToken1234567890";
const SERVICE_ID = "service-1234567890";

test("production runs source reads isolated Task Center, transcript artifacts and services without fixtures", async () => {
  const { db } = dbModule;
  try {
    userModule.createUser({
      id: USER_ID,
      username: "mobile-runs-source",
      passwordHash: "not-a-real-password-hash",
      role: "member",
    });
    hostModule.insertHost(USER_ID, HOST_ID, {
      name: "Studio PC",
      kind: "local",
      enabled: true,
    });
    turnModule.recordTurnActivity({
      userId: USER_ID,
      hostId: HOST_ID,
      threadId: "thread-1",
      turnId: "turn-1",
      status: "running",
      at: NOW,
    });
    serviceModule.insertServiceRow({
      id: SERVICE_ID,
      userId: USER_ID,
      hostId: HOST_ID,
      port: 4321,
      label: "Preview",
      hostLabel: "preview-host",
      token: "service-token-must-not-leave",
    });
    db.prepare(
      `INSERT INTO media_refs
        (token, user_id, host_id, scope, workspace_id, path, cwd, kind, mime, name, size,
         created_at, expires_at)
       VALUES (?, ?, ?, 'upload', NULL, ?, NULL, 'image', 'image/png', 'preview.png', 10, ?, ?)`,
    ).run(
      MEDIA_TOKEN,
      USER_ID,
      HOST_ID,
      "/home/private/preview.png",
      NOW,
      NOW + 60_000,
    );

    const sessionSource = {
      async listWork() {
        return { hosts: [], workspaces: [], sessions: [], attention: [] };
      },
      async readTranscript() {
        return {
          hasOlder: false,
          turns: [{
            id: "turn-1",
            status: "running",
            startedAt: NOW,
            completedAt: null,
            durationMs: null,
            error: null,
            items: [
              {
                id: "file-change-1",
                type: "fileChange",
                text: null,
                media: [],
                raw: {
                  type: "fileChange",
                  changes: [{
                    path: "src/example.ts",
                    kind: { type: "update" },
                    diff: "@@ -1 +1 @@\n-old\n+new",
                  }],
                },
              },
              {
                id: "media-1",
                type: "assistantMessage",
                text: "preview",
                media: [{
                  kind: "image",
                  url: "/api/media?media=hidden",
                  media: MEDIA_TOKEN,
                  mime: "image/png",
                  name: "preview.png",
                  bytes: 10,
                }],
                raw: { type: "assistantMessage", text: "preview" },
              },
            ],
          }],
        };
      },
    };
    const source = sourceModule.createGatewayMobileRunsSource({
      sessionSource,
      now: () => NOW,
    });
    const model = new readModelModule.GatewayMobileRunsReadModel({
      source,
      now: () => NOW,
      refreshMs: 0,
    });
    const auth = {
      userId: USER_ID,
      deviceId: "dev:v1:44444444-4444-4444-8444-444444444444",
      grantRevision: "1",
      grants: ["tasks.read", "transcripts.read", "services.open"],
    };
    const snapshot = await model.readRunsSnapshot(auth, new AbortController().signal);
    assert.equal(snapshot.tasks.length, 1);
    const task = snapshot.tasks[0]!;
    assert.equal(task.hostId, HOST_ID);
    assert.equal(task.state, "running");
    assert.equal(task.availability, "unknown");
    assert.ok(task.conversationId?.startsWith("sess:v1:"));

    const artifacts = await model.readRunArtifacts(
      { taskId: task.id, sessionId: task.conversationId! },
      auth,
      new AbortController().signal,
    );
    assert.equal(artifacts.sessionId, task.conversationId);
    assert.equal(artifacts.workspaceLabel, "Workspace");
    assert.equal(artifacts.changes[0]?.path, "src/example.ts");
    assert.match(artifacts.changes[0]?.patch ?? "", /\+new/);
    const media = artifacts.artifacts.find((entry) => entry.kind === "image");
    assert.equal(media?.state, "ready");
    if (media?.state === "ready") {
      assert.equal(media.resource, `artifact:v1:${MEDIA_TOKEN}`);
      assert.equal(media.byteLength, 10);
    }
    assert.equal(artifacts.services[0]?.state, "confirmation-required");
    assert.equal(artifacts.services[0]?.resource, `service:v1:${SERVICE_ID}`);
    const serialized = JSON.stringify(artifacts);
    assert.equal(serialized.includes("/home/private"), false);
    assert.equal(serialized.includes("service-token-must-not-leave"), false);

    const withoutServiceGrant = await model.readRunArtifacts(
      { taskId: task.id, sessionId: task.conversationId! },
      { ...auth, grants: ["tasks.read", "transcripts.read"] },
      new AbortController().signal,
    );
    assert.equal(withoutServiceGrant.services[0]?.state, "permission-denied");
    assert.notEqual(
      withoutServiceGrant.services[0]?.resource,
      `service:v1:${SERVICE_ID}`,
    );
  } finally {
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

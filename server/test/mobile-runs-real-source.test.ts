import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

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

after(() => {
  dbModule.db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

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

    const directReads: Array<{
      readonly userId: string;
      readonly hostId: string;
      readonly provider: string;
      readonly nativeId: string;
      readonly turns: number;
    }> = [];
    const transcriptReader = {
      async readTranscript(
        userId: string,
        target: {
          readonly host: { readonly id: string };
          readonly provider: string;
          readonly nativeId: string;
        },
        options: { readonly turns: number },
      ) {
        directReads.push({
          userId,
          hostId: target.host.id,
          provider: target.provider,
          nativeId: target.nativeId,
          turns: options.turns,
        });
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
      transcriptReader,
      now: () => NOW,
      hostAvailability: () => ({ availability: "reachable", freshness: "live" }),
    });
    const model = new readModelModule.GatewayMobileRunsReadModel({
      source,
      now: () => NOW,
      refreshMs: 0,
    });
    const auth = {
      userId: USER_ID,
      deviceId: "dev:v1:44444444-4444-4444-8444-444444444444",
      gatewayId: "gw:v1:runs-source",
      grantRevision: "1",
      grants: ["tasks.read", "transcripts.read", "services.open"],
      grantScopes: [
        {
          capability: "tasks.read",
          resource: { kind: "gateway", id: "gw:v1:runs-source" },
          constraints: {},
        },
        {
          capability: "transcripts.read",
          resource: { kind: "gateway", id: "gw:v1:runs-source" },
          constraints: {},
        },
        {
          capability: "services.open",
          resource: { kind: "service", id: SERVICE_ID },
          constraints: {},
        },
      ],
    };
    const snapshot = await model.readRunsSnapshot(auth, new AbortController().signal);
    assert.equal(snapshot.tasks.length, 1);
    const task = snapshot.tasks[0]!;
    assert.equal(task.hostId, HOST_ID);
    assert.equal(task.state, "running");
    assert.equal(task.availability, "reachable");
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
    assert.deepEqual(directReads, [{
      userId: USER_ID,
      hostId: HOST_ID,
      provider: "codex",
      nativeId: "thread-1",
      turns: 500,
    }]);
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
    // Shared fixture cleanup runs after all tests in this file.
  }
});

function scopedAuth(input: {
  readonly gatewayId?: string;
  readonly grantScopes: readonly Record<string, unknown>[];
  readonly grants?: readonly string[];
}): {
  readonly userId: string;
  readonly deviceId: string;
  readonly gatewayId: string;
  readonly grantRevision: string;
  readonly grants: readonly string[];
  readonly grantScopes: readonly Record<string, unknown>[];
} {
  return {
    userId: USER_ID,
    deviceId: "dev:v1:55555555-5555-4555-8555-555555555555",
    gatewayId: input.gatewayId ?? "gw:v1:runs-scope",
    grantRevision: "2",
    grants:
      input.grants ??
      [...new Set(input.grantScopes.map((scope) => String(scope.capability)))],
    grantScopes: input.grantScopes,
  };
}

test("disabled Host history, task-scope filtering, conversation scope and service scope stay explicit", async () => {
  const { db } = dbModule;
  const disabledHostId = "mobile-runs-disabled-host";
  hostModule.insertHost(USER_ID, disabledHostId, {
    name: "Archive PC",
    kind: "local",
    enabled: false,
  });
  turnModule.recordTurnActivity({
    userId: USER_ID,
    hostId: disabledHostId,
    threadId: "thread-disabled",
    turnId: "turn-disabled",
    status: "completed",
    at: NOW - 1_000,
  });

  const gatewayScopes = [
    {
      capability: "tasks.read",
      resource: { kind: "gateway", id: "gw:v1:runs-scope" },
      constraints: {},
    },
    {
      capability: "transcripts.read",
      resource: { kind: "gateway", id: "gw:v1:runs-scope" },
      constraints: {},
    },
  ];
  const sessionCalls = { count: 0 };
  const transcriptReader = {
    async readTranscript() {
      sessionCalls.count += 1;
      return { hasOlder: false, turns: [] };
    },
  };
  const source = sourceModule.createGatewayMobileRunsSource({
    transcriptReader,
    now: () => NOW,
  });
  const model = new readModelModule.GatewayMobileRunsReadModel({
    source,
    now: () => NOW,
  });
  const gatewayAuth = scopedAuth({ grantScopes: gatewayScopes });
  const all = await model.readRunsSnapshot(gatewayAuth, new AbortController().signal);
  const disabledTask = all.tasks.find((task) => task.hostId === disabledHostId);
  assert.ok(disabledTask, "disabled Host history must remain visible");
  assert.equal(disabledTask.availability, "unknown");
  assert.equal(disabledTask.sourceFreshness, "unknown");

  const taskAuth = scopedAuth({
    grantScopes: [{
      capability: "tasks.read",
      resource: { kind: "task", id: disabledTask.id },
      constraints: {},
    }],
    grants: ["tasks.read"],
  });
  const scoped = await model.readRunsSnapshot(taskAuth, new AbortController().signal);
  assert.deepEqual(scoped.tasks.map((task) => task.id), [disabledTask.id]);
  assert.equal(scoped.delegations.length, 0);
  assert.equal(scoped.swarms.length, 0);
  assert.equal(scoped.capabilities.delegations, "unsupported");
  assert.equal(scoped.capabilities.swarms, "unsupported");

  const expiredAuth = scopedAuth({
    grantScopes: [{
      capability: "tasks.read",
      resource: { kind: "task", id: disabledTask.id },
      constraints: { expiresAt: NOW },
    }],
    grants: ["tasks.read"],
  });
  await assert.rejects(
    model.readRunsSnapshot(expiredAuth, new AbortController().signal),
    (error: unknown) =>
      error instanceof Error && "code" in error && error.code === "forbidden",
  );

  const targetTask = all.tasks.find((task) => task.hostId === HOST_ID)!;
  const workspaceId = "mobile-runs-workspace-scope";
  dbModule.insertWorkspace({
    id: workspaceId,
    userId: USER_ID,
    projectId: null,
    hostId: HOST_ID,
    cwd: "/fixture/mobile-runs-workspace",
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  const { cachedSummary } = await import("../src/sessions.js");
  assert.equal(
    cachedSummary(HOST_ID, "thread-1"),
    null,
    "cold-start workspace authorization must not depend on an in-process summary cache",
  );
  const taskWorkspaces = await import("../src/db/taskWorkspaces.js");
  taskWorkspaces.createTaskWorkspace({
    id: "task-workspace-mobile-runs-scope",
    userId: USER_ID,
    hostId: HOST_ID,
    projectCwd: "/fixture/mobile-runs-workspace",
    title: "Cold-start workspace binding",
    initialSessions: [{
      hostId: HOST_ID,
      sessionId: "thread-1",
      provider: "codex",
    }],
  });
  const wrongConversationAuth = scopedAuth({
    grantScopes: [{
      capability: "transcripts.read",
      resource: { kind: "conversation", id: "thread-other" },
      constraints: {},
    }],
    grants: ["transcripts.read"],
  });
  await assert.rejects(
    model.readRunArtifacts(
      { taskId: targetTask.id, sessionId: targetTask.conversationId! },
      wrongConversationAuth,
      new AbortController().signal,
    ),
    (error: unknown) =>
      error instanceof Error && "code" in error && error.code === "forbidden",
  );
  assert.equal(sessionCalls.count, 0, "out-of-scope artifact reads must not touch transcripts");

  const nativeConversationAuth = scopedAuth({
    grantScopes: [{
      capability: "transcripts.read",
      resource: { kind: "conversation", id: "thread-1" },
      constraints: {},
    }],
    grants: ["transcripts.read"],
  });
  const scopedArtifacts = await model.readRunArtifacts(
    { taskId: targetTask.id, sessionId: targetTask.conversationId! },
    nativeConversationAuth,
    new AbortController().signal,
  );
  assert.equal(scopedArtifacts.sessionId, targetTask.conversationId);
  assert.equal(sessionCalls.count, 1);

  const wrongWorkspaceAuth = scopedAuth({
    grantScopes: [{
      capability: "transcripts.read",
      resource: { kind: "workspace", id: "workspace-not-this-one" },
      constraints: {},
    }],
    grants: ["transcripts.read"],
  });
  await assert.rejects(
    model.readRunArtifacts(
      { taskId: targetTask.id, sessionId: targetTask.conversationId! },
      wrongWorkspaceAuth,
      new AbortController().signal,
    ),
    (error: unknown) =>
      error instanceof Error && "code" in error && error.code === "forbidden",
  );
  const workspaceAuth = scopedAuth({
    grantScopes: [{
      capability: "transcripts.read",
      resource: { kind: "workspace", id: workspaceId },
      constraints: {},
    }],
    grants: ["transcripts.read"],
  });
  const workspaceArtifacts = await model.readRunArtifacts(
    { taskId: targetTask.id, sessionId: targetTask.conversationId! },
    workspaceAuth,
    new AbortController().signal,
  );
  assert.equal(workspaceArtifacts.sessionId, targetTask.conversationId);

  const summaryWorkspaceId = "mobile-runs-summary-workspace";
  dbModule.insertWorkspace({
    id: summaryWorkspaceId,
    userId: USER_ID,
    projectId: null,
    hostId: HOST_ID,
    cwd: "/fixture/summary-fallback-workspace",
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  turnModule.recordTurnActivity({
    userId: USER_ID,
    hostId: HOST_ID,
    threadId: "thread-summary",
    turnId: "turn-summary",
    status: "running",
    at: NOW - 500,
  });
  const { rememberSummary } = await import("../src/sessions/cache.js");
  rememberSummary(HOST_ID, "thread-summary", {
    cwd: "/fixture/summary-fallback-workspace",
  } as never);
  const summaryGatewayAuth = {
    ...gatewayAuth,
    deviceId: "dev:v1:77777777-7777-4777-8777-777777777777",
  };
  const withSummaryTask = await model.readRunsSnapshot(
    summaryGatewayAuth,
    new AbortController().signal,
  );
  const summaryTask = withSummaryTask.tasks.find(
    (candidate) =>
      candidate.hostId === HOST_ID && candidate.nativeId === "turn-summary",
  );
  assert.ok(summaryTask?.conversationId);
  const summaryWorkspaceAuth = scopedAuth({
    grantScopes: [{
      capability: "transcripts.read",
      resource: { kind: "workspace", id: summaryWorkspaceId },
      constraints: {},
    }],
    grants: ["transcripts.read"],
  });
  const callsBeforeSummary = sessionCalls.count;
  const summaryArtifacts = await model.readRunArtifacts(
    { taskId: summaryTask.id, sessionId: summaryTask.conversationId },
    summaryWorkspaceAuth,
    new AbortController().signal,
  );
  assert.equal(summaryArtifacts.sessionId, summaryTask.conversationId);
  assert.equal(sessionCalls.count, callsBeforeSummary + 1);

  const unknownHostArtifacts = await model.readRunArtifacts(
    { taskId: targetTask.id, sessionId: targetTask.conversationId! },
    gatewayAuth,
    new AbortController().signal,
  );
  assert.equal(unknownHostArtifacts.services[0]?.state, "unavailable");
  assert.equal("resource" in (unknownHostArtifacts.services[0] ?? {}), false);

  const reachableSource = sourceModule.createGatewayMobileRunsSource({
    transcriptReader,
    now: () => NOW,
    hostAvailability: () => ({ availability: "reachable", freshness: "live" }),
  });
  const reachableModel = new readModelModule.GatewayMobileRunsReadModel({
    source: reachableSource,
    now: () => NOW,
  });
  const wrongServiceAuth = scopedAuth({
    grantScopes: [
      ...gatewayScopes,
      {
        capability: "services.open",
        resource: { kind: "service", id: "service-not-the-one" },
        constraints: {},
      },
    ],
  });
  const deniedService = await reachableModel.readRunArtifacts(
    { taskId: targetTask.id, sessionId: targetTask.conversationId! },
    wrongServiceAuth,
    new AbortController().signal,
  );
  assert.equal(deniedService.services[0]?.state, "permission-denied");
  assert.equal("resource" in (deniedService.services[0] ?? {}), false);

  const expiredServiceAuth = scopedAuth({
    grantScopes: [
      ...gatewayScopes,
      {
        capability: "services.open",
        resource: { kind: "service", id: SERVICE_ID },
        constraints: { expiresAt: NOW },
      },
    ],
  });
  const expiredService = await reachableModel.readRunArtifacts(
    { taskId: targetTask.id, sessionId: targetTask.conversationId! },
    expiredServiceAuth,
    new AbortController().signal,
  );
  assert.equal(expiredService.services[0]?.state, "permission-denied");
  assert.equal("resource" in (expiredService.services[0] ?? {}), false);
  db.prepare("SELECT 1").get();
});

test("runs.snapshot reads no live AGY RPC and reports unknown when no cache exists", async () => {
  const crypto = await import("node:crypto");
  const agents = await import("../src/agents.js");
  const agentId = crypto.randomUUID();
  const token = crypto.randomBytes(20).toString("base64url");
  const instanceId = `runs-cache-only-${crypto.randomUUID()}`;
  dbModule.insertAgent(
    USER_ID,
    agentId,
    "Runs cache fixture agent",
    agents.agentTokenHash(token),
  );
  const registered = agents.pollAgentFrames(token, instanceId);
  assert.ok(registered);
  agents.handleAgentFrame(registered.session, {
    t: "hello",
    instanceId,
    hosts: [{
      alias: "agy-cache-only",
      label: "AGY Cache Host",
      providers: ["agy"],
      platform: "posix",
      state: "online",
    }],
  });
  const hostId = agents.hostIdForAlias(agentId, "agy-cache-only");
  dbModule.insertWorkspace({
    id: "workspace-agy-cache-only",
    userId: USER_ID,
    projectId: null,
    hostId,
    cwd: dataDir,
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  agents.pollAgentFrames(token, instanceId);

  try {
    const agyModule = await import("../src/agy.js");
    const cachedNow = Date.now();
    const source = sourceModule.createGatewayMobileRunsSource({
      now: () => Date.now(),
    });
    const model = new readModelModule.GatewayMobileRunsReadModel({
      source,
      now: () => Date.now(),
    });
    const auth = scopedAuth({
      grantScopes: [{
        capability: "tasks.read",
        resource: { kind: "gateway", id: "gw:v1:runs-scope" },
        constraints: {},
      }],
      grants: ["tasks.read"],
    });
    const snapshot = await model.readRunsSnapshot(auth, new AbortController().signal);
    assert.equal(snapshot.capabilities.swarms, "unknown");
    assert.deepEqual(snapshot.swarms, []);
    const frames = agents.pollAgentFrames(token, instanceId)?.frames ?? [];
    assert.equal(
      frames.some((frame) => frame.t === "rpc" || frame.t === "agy"),
      false,
      "runs.snapshot must not fan out an AGY list RPC",
    );

    const host = dbModule.getHost(USER_ID, hostId);
    assert.ok(host);
    const listing = agyModule.listAgyConversations(USER_ID, host);
    let rpcFrame: Record<string, unknown> | undefined;
    const rpcDeadline = Date.now() + 500;
    while (!rpcFrame && Date.now() < rpcDeadline) {
      const pendingFrames = agents.pollAgentFrames(token, instanceId)?.frames ?? [];
      rpcFrame = pendingFrames.find((frame) => frame.t === "agy") as
        | Record<string, unknown>
        | undefined;
      if (!rpcFrame) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(rpcFrame, "the explicit cache warmer should issue an AGY list request");
    const cachedConversations = [
      ...Array.from({ length: 70 }, (_, index) => ({
        id: `77777777-7777-4777-8777-${String(index + 1).padStart(12, "0")}`,
        title: `Ordinary ${index}`,
        preview: "No swarm summary",
        workspace: dataDir,
        workspaces: [dataDir],
        updatedAt: cachedNow,
        numSteps: 4,
        internal: false,
        archived: false,
        running: true,
      })),
      ...Array.from({ length: 10 }, (_, index) => {
        const offset = 70 + index;
        return {
          id: `77777777-7777-4777-8777-${String(offset + 1).padStart(12, "0")}`,
          title: `Archived swarm ${index}`,
          preview: "Archived",
          workspace: dataDir,
          workspaces: [dataDir],
          updatedAt: cachedNow,
          numSteps: 4,
          internal: false,
          archived: true,
          running: false,
          swarmSummary: {
            hasSwarm: true,
            title: `Archived swarm ${index}`,
            activeCount: 1,
            waitingCount: 0,
            stoppedCount: 0,
            killedCount: 0,
            totalMembers: 1,
            boardHeadSeq: 3,
            planDone: 0,
            planTotal: 1,
          },
        };
      }),
      ...Array.from({ length: 10 }, (_, index) => {
        const offset = 80 + index;
        return {
          id: `77777777-7777-4777-8777-${String(offset + 1).padStart(12, "0")}`,
          title: `Other workspace swarm ${index}`,
          preview: "Out of workspace",
          workspace: "/not-the-task-workspace",
          workspaces: ["/not-the-task-workspace"],
          updatedAt: cachedNow,
          numSteps: 4,
          internal: false,
          archived: false,
          running: true,
          swarmSummary: {
            hasSwarm: true,
            title: `Other workspace swarm ${index}`,
            activeCount: 1,
            waitingCount: 0,
            stoppedCount: 0,
            killedCount: 0,
            totalMembers: 1,
            boardHeadSeq: 3,
            planDone: 0,
            planTotal: 1,
          },
        };
      }),
      ...Array.from({ length: 70 }, (_, index) => {
        const offset = 90 + index;
        return {
          id: `77777777-7777-4777-8777-${String(offset + 1).padStart(12, "0")}`,
          title: `Cached swarm ${index}`,
          preview: "Swarm cached without a live read",
          workspace: dataDir,
          workspaces: [dataDir],
          updatedAt: cachedNow,
          numSteps: 4,
          internal: false,
          archived: false,
          running: true,
          swarmSummary: {
            hasSwarm: true,
            title: `Cached swarm ${index}`,
            activeCount: 1,
            waitingCount: 0,
            stoppedCount: 0,
            killedCount: 0,
            totalMembers: 1,
            boardHeadSeq: 3,
            planDone: 0,
            planTotal: 1,
          },
        };
      }),
    ];
    agents.handleAgentFrame(registered.session, {
      t: "agyResult",
      hostId,
      id: rpcFrame.id,
      result: {
        conversations: cachedConversations,
      },
    });
    const warmed = await listing;
    assert.equal(warmed.conversations.length, 160);
    agents.pollAgentFrames(token, instanceId);
    const cached = await model.readRunsSnapshot(auth, new AbortController().signal);
    assert.equal(cached.capabilities.swarms, "supported");
    assert.equal(cached.swarms.length, 64);
    assert.equal(cached.omitted.swarms, 6);
    assert.equal(
      cached.swarms.some((swarm) => swarm.title === "Cached swarm 0"),
      true,
    );
    const afterCachedRead = agents.pollAgentFrames(token, instanceId)?.frames ?? [];
    assert.equal(
      afterCachedRead.some((frame) => frame.t === "rpc" || frame.t === "agy"),
      false,
      "runs.snapshot must only read the process-local AGY cache",
    );
  } finally {
    agents.dropAgentSocket(agentId, registered.session);
  }
});

test("runs artifact reader uses direct bounded provider reads with no discovery path", () => {
  const sourceText = fs.readFileSync(
    path.resolve(import.meta.dirname, "../src/mobile/runs/source.ts"),
    "utf8",
  );
  const readerText = fs.readFileSync(
    path.resolve(import.meta.dirname, "../src/mobile/runs/sourceTranscript.ts"),
    "utf8",
  );
  for (const text of [sourceText, readerText]) {
    assert.doesNotMatch(
      text,
      /gatewaySessionSource|createGatewayMobileSessionSource|discoverIndexedSessions|sessionIndex|listAgyConversations|agentAgy/,
    );
  }
  assert.match(sourceText, /createDirectRunsTranscriptReader\(\)/);
  assert.match(readerText, /readSession\(/);
  assert.match(readerText, /readClaudeTranscript\(/);
  assert.match(readerText, /readLocalAgySessionTranscript\(/);
  assert.match(readerText, /readRemoteAgySessionTranscript\(/);
});

test("cached AGY selection filters before budgets and enforces a hard scan cap", async () => {
  const { selectBoundedAgyCandidates } = await import(
    "../src/mobile/runs/sourceSwarms.js"
  );
  const swarmSummary = (title: string) => ({
    hasSwarm: true,
    title,
    activeCount: 1,
    waitingCount: 0,
    stoppedCount: 0,
    killedCount: 0,
    totalMembers: 1,
    boardHeadSeq: 3,
    planDone: 0,
    planTotal: 1,
  });
  const conversations = Array.from({ length: 65 }, (_, index) => ({
    internal: false,
    archived: false,
    numSteps: 1,
    title: `Swarm ${index}`,
    workspace: "/workspace",
    workspaces: ["/workspace"],
    swarmSummary: swarmSummary(`Swarm ${index}`),
  }));
  const countBounded = selectBoundedAgyCandidates([{
    host: { id: "host-1" },
    conversations,
  }] as never);
  assert.equal(countBounded.candidates.length, 64);
  assert.equal(countBounded.omitted, 1);

  const scanBoundedConversations = Array.from({ length: 65 }, (_, index) => {
    const conversation: Record<string, unknown> = {
      internal: false,
      archived: false,
      numSteps: 1,
      title: `Swarm ${index}`,
      workspace: "/workspace",
      workspaces: ["/workspace"],
      swarmSummary: swarmSummary(`Swarm ${index}`),
    };
    if (index === 64) {
      Object.defineProperty(conversation, "swarmSummary", {
        enumerable: true,
        get() {
          throw new Error("summary mapped past the pre-budget cap");
        },
      });
    }
    return conversation;
  });
  const scanBounded = selectBoundedAgyCandidates([{
    host: { id: "host-1" },
    conversations: scanBoundedConversations,
  }] as never, { maxScan: 64 });
  assert.equal(scanBounded.scanned, 64);
  assert.equal(scanBounded.scanTruncated, true);
  assert.equal(scanBounded.candidates.length, 64);

  const mixedConversations = [
    ...Array.from({ length: 64 }, (_, index) => ({
      internal: false,
      archived: index % 2 === 0,
      numSteps: 1,
      title: `Ordinary ${index}`,
      workspace: "/workspace",
      workspaces: ["/workspace"],
    })),
    {
      internal: false,
      archived: false,
      numSteps: 1,
      title: "Different workspace",
      workspace: "/other",
      workspaces: ["/other"],
      swarmSummary: swarmSummary("Different workspace"),
    },
    {
      internal: false,
      archived: false,
      numSteps: 1,
      title: "real",
      workspace: "/workspace",
      workspaces: ["/workspace"],
      swarmSummary: swarmSummary("real"),
    },
  ];
  const filtered = selectBoundedAgyCandidates([{
    host: { id: "host-1" },
    conversations: mixedConversations,
  }] as never, {
    maxCandidates: 2,
    accept: (_source: unknown, conversation: { readonly title?: string }) =>
      conversation.title === "real",
  });
  assert.equal(filtered.candidates.length, 1);
  assert.equal(filtered.candidates[0]?.conversation.title, "real");
  assert.equal(filtered.omitted, 0);

  const byteHeavy = Array.from({ length: 8 }, (_, index) => ({
    internal: false,
    archived: false,
    numSteps: 1,
    title: `${index}:${"x".repeat(4_000)}`,
    workspace: "/workspace",
    workspaces: ["/workspace"],
    swarmSummary: swarmSummary(`Heavy ${index}`),
  }));
  const byteBounded = selectBoundedAgyCandidates([{
    host: { id: "host-1" },
    conversations: byteHeavy,
  }] as never, { maxBytes: 1_500 });
  assert.ok(byteBounded.candidates.length < byteHeavy.length);
  assert.ok(byteBounded.omitted > 0);
});

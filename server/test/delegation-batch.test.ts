import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "delegation-batch-"));
process.env.CODEX_HUB_DATA = path.join(root, "data");
process.env.CODEX_HUB_SECRET = crypto.randomBytes(32).toString("hex");

const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const { db: connection } = await import("../src/db/core.js");
const { delegationBatchRouter } = await import("../src/routes/delegationBatch.js");
const { idempotencyContract } = await import("../src/idempotency.js");

const user = db.createUser({
  id: "batch-owner",
  username: "batch-owner",
  passwordHash: auth.hashPassword("fixture-password"),
  role: "member",
});
const agent = db.insertAgent(user.id, "batch-agent", "Batch source", "fixture-token-hash");
const hosts = ["one", "two"].map((tag) => db.insertHost(user.id, `batch-${tag}`, {
  name: `Batch ${tag}`,
  kind: "local",
  providers: ["codex", "claude-code"],
}));
const workspaces = hosts.map((host, index) => db.insertWorkspace({
  id: `batch-workspace-${index + 1}`,
  userId: user.id,
  projectId: null,
  hostId: host.id,
  cwd: root,
  branch: null,
  kind: "checkout",
  parentWorkspaceId: null,
}));
for (const [index, workspace] of workspaces.entries()) {
  db.savePathMapping({
    userId: user.id,
    hostId: workspace.hostId,
    workspaceId: workspace.id,
    localRoot: root,
    hostRoot: root,
    state: "verified",
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: null,
    verifiedAt: Date.now() + index,
    errorCode: null,
    error: null,
  });
}

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  (req as express.Request & { cookies: Record<string, string> }).cookies =
    Object.fromEntries(String(req.headers.cookie ?? "").split(";").filter(Boolean).map((item) => {
      const at = item.indexOf("=");
      return [item.slice(0, at).trim(), item.slice(at + 1)];
    }));
  (req as express.Request & { user?: unknown }).user = auth.currentUser(req);
  next();
});
app.use(idempotencyContract);
app.use("/api/delegations", delegationBatchRouter);

const server = http.createServer(app);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;

async function batch(
  body: Record<string, unknown>,
  operationId = crypto.randomUUID(),
): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> {
  const response = await fetch(`${base}/delegations/batch`, {
    method: "POST",
    headers: {
      cookie: `ch_session=${auth.createSessionToken(user.id)}`,
      "content-type": "application/json",
      "Idempotency-Key": operationId,
    },
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
    headers: response.headers,
  };
}

function nativeBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sourceAgentId: agent.id,
    sourceHostId: hosts[0].id,
    maxRounds: 3,
    steps: [
      {
        stepId: "plan",
        target: {
          hostId: hosts[0].id,
          workspaceId: workspaces[0].id,
          providerId: "codex",
        },
        taskText: "Plan the change",
        permission: "readonly",
        dependsOnStepIds: [],
      },
      {
        stepId: "verify",
        target: {
          hostId: hosts[1].id,
          workspaceId: workspaces[1].id,
          providerId: "claude-code",
        },
        taskText: "Verify the change",
        permission: "readonly",
        dependsOnStepIds: ["plan"],
      },
    ],
    ...overrides,
  };
}

test.after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  connection.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("one batch atomically creates two dependent plans and a pending review", async () => {
  const result = await batch(nativeBody());
  assert.equal(result.status, 201, JSON.stringify(result.body));
  const review = result.body.review as Record<string, unknown>;
  const steps = result.body.steps as Array<{ stepId: string; planId: string }>;
  assert.equal(review.status, "pending_confirmation");
  assert.equal(review.maxRounds, 3);
  assert.deepEqual(steps.map((step) => step.stepId), ["plan", "verify"]);

  const plans = db.listDelegations(user.id);
  assert.equal(plans.length, 2);
  const byId = new Map(plans.map((plan) => [plan.id, plan]));
  const planStep = byId.get(steps[0].planId)!;
  const verifyStep = byId.get(steps[1].planId)!;
  assert.deepEqual(planStep.dependsOn, []);
  assert.deepEqual(verifyStep.dependsOn, [planStep.id]);
  assert.equal(planStep.status, "planned");
  assert.equal(verifyStep.targetProviderId, "claude-code");
  assert.equal(db.listDelegationReviews(user.id)[0]?.planIds.length, 2);
  assert.equal(db.listDelegationRuntimeRuns(user.id).length, 0);

  const replay = await batch(nativeBody(), result.headers.get("Idempotency-Key")!);
  assert.equal(replay.status, 201);
  assert.equal(replay.headers.get("Idempotency-Replayed"), "true");
  assert.equal((replay.body.review as Record<string, unknown>).id, review.id);
  assert.equal(db.listDelegations(user.id).length, 2);
});

test("cycles, unknown dependencies, duplicates and invalid targets leave zero residue", async () => {
  const before = db.listDelegations(user.id).length;
  const cycleBody = nativeBody();
  (cycleBody.steps as Array<Record<string, unknown>>)[0].dependsOnStepIds = ["verify"];
  const cycle = await batch(cycleBody);
  assert.equal(cycle.status, 409);
  assert.equal(cycle.body.code, "dependency_cycle");

  const unknownBody = nativeBody();
  (unknownBody.steps as Array<Record<string, unknown>>)[1].dependsOnStepIds = ["missing"];
  const unknown = await batch(unknownBody);
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.code, "unknown_step_dependency");

  const duplicateBody = nativeBody();
  (duplicateBody.steps as Array<Record<string, unknown>>)[1].stepId = "plan";
  const duplicate = await batch(duplicateBody);
  assert.equal(duplicate.status, 400);
  assert.equal(duplicate.body.code, "duplicate_step_id");

  const deepBody = nativeBody();
  const deepSteps = deepBody.steps as Array<Record<string, unknown>>;
  deepSteps.push({
    stepId: "ship",
    target: {
      hostId: hosts[0].id,
      workspaceId: workspaces[0].id,
      providerId: "codex",
    },
    taskText: "Ship the change",
    permission: "readonly",
    dependsOnStepIds: ["verify"],
  });
  deepSteps.push({
    stepId: "announce",
    target: {
      hostId: hosts[1].id,
      workspaceId: workspaces[1].id,
      providerId: "claude-code",
    },
    taskText: "Announce the change",
    permission: "readonly",
    dependsOnStepIds: ["ship"],
  });
  const deep = await batch(deepBody);
  assert.equal(deep.status, 400);
  assert.equal(deep.body.code, "dependency_depth_exceeded");

  const shallowRounds = nativeBody({ maxRounds: 1 });
  const tooShallow = await batch(shallowRounds);
  assert.equal(tooShallow.status, 400);
  assert.equal(tooShallow.body.code, "max_rounds_too_small");

  const invalidTarget = nativeBody();
  ((invalidTarget.steps as Array<Record<string, unknown>>)[1].target as Record<string, unknown>).hostId =
    "missing-host";
  const invalid = await batch(invalidTarget);
  assert.equal(invalid.status, 404);
  assert.equal(db.listDelegations(user.id).length, before);

  const unsupportedProvider = nativeBody();
  ((unsupportedProvider.steps as Array<Record<string, unknown>>)[1].target as Record<string, unknown>)
    .providerId = "agy";
  const unsupported = await batch(unsupportedProvider);
  assert.equal(unsupported.status, 409);
  assert.equal(unsupported.body.code, "provider_not_supported");
  assert.equal(db.listDelegations(user.id).length, before);
});

test("idempotency rejects different content and concurrent duplicates create one batch", async () => {
  const key = crypto.randomUUID();
  const first = await batch(nativeBody(), key);
  assert.equal(first.status, 201);
  const conflictingBody = nativeBody();
  (conflictingBody.steps as Array<Record<string, unknown>>)[0].taskText = "Different task";
  const conflict = await batch(conflictingBody, key);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, "idempotency_key_reused");

  const before = db.listDelegations(user.id).length;
  const concurrentKey = crypto.randomUUID();
  const [left, right] = await Promise.all([
    batch(nativeBody(), concurrentKey),
    batch(nativeBody(), concurrentKey),
  ]);
  assert.ok([left.status, right.status].includes(201));
  assert.ok([left.status, right.status].every((status) => status === 201 || status === 202));
  assert.equal(db.listDelegations(user.id).length, before + 2);
});

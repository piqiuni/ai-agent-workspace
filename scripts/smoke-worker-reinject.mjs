#!/usr/bin/env node
// Manual real-model smoke: Gateway-hosted `codex exec` plus summary reinjection.
// This contacts the signed-in Codex account twice. Do not run it in CI.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "aiaw-reinject-data-"));
const workspace = await mkdtemp(path.join(tempBase, "aiaw-reinject-project-"));

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function ready(url, child) {
  for (let attempt = 0; attempt < 150 && child.exitCode === null; attempt += 1) {
    const response = await fetch(url, { signal: AbortSignal.timeout(1_000) }).catch(() => null);
    if (response?.ok) return;
    await delay(100);
  }
  throw new Error(`Gateway did not start: ${url}`);
}

let cookie = "";
let hub = null;

async function call(url, options = {}) {
  const response = await fetch(url, {
    method: options.method ?? "GET",
    headers: {
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
  });
  const setCookie = response.headers.getSetCookie?.() ?? [];
  if (setCookie.length > 0) cookie = setCookie[0].split(";")[0];
  const body = await response.json().catch(() => null);
  return { status: response.status, body };
}

async function waitFor(check, label, timeoutMs = 240_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(500);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

try {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  hub = spawn(process.execPath, ["server/dist/index.js"], {
    cwd: root,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      CODEX_HUB_DATA: temp,
      CODEX_HUB_SECRET: randomBytes(32).toString("hex"),
      CODEX_HUB_ALLOW_INITIAL_SETUP: "1",
    },
    stdio: ["pipe", "inherit", "inherit"],
    windowsHide: true,
  });
  await ready(`${url}/api/health`, hub);

  const username = "worker-reinject-smoke";
  const password = randomBytes(24).toString("hex");
  assert.equal(
    (await call(`${url}/api/auth/setup`, { method: "POST", body: { username, password } })).status,
    200,
  );
  assert.equal(
    (await call(`${url}/api/auth/login`, { method: "POST", body: { username, password } })).status,
    200,
  );

  const agent = await call(`${url}/api/agents`, {
    method: "POST",
    body: { name: "Real worker planner" },
  });
  assert.equal(agent.status, 200, JSON.stringify(agent.body));
  const sourceAgentId = agent.body.agent.id;

  const host = await call(`${url}/api/hosts`, {
    method: "POST",
    body: { name: "Real worker host", kind: "local" },
  });
  assert.equal(host.status, 200, JSON.stringify(host.body));
  const hostId = host.body.host.id;

  const registered = await call(`${url}/api/workspaces`, {
    method: "POST",
    body: { hostId, cwd: workspace, branch: "main" },
  });
  assert.equal(registered.status, 201);
  const workspaceId = registered.body.workspace.id;
  assert.equal(
    (await call(`${url}/api/workspaces/${workspaceId}/verify`, { method: "POST", body: {} })).status,
    200,
  );

  const session = await call(`${url}/api/hosts/${hostId}/sessions`, {
    method: "POST",
    body: { provider: "codex", workspaceId },
  });
  assert.equal(session.status, 201, JSON.stringify(session.body));
  const sessionId = session.body.sessionId;

  const delegation = await call(`${url}/api/delegations`, {
    method: "POST",
    body: {
      sourceAgentId,
      sourceHostId: hostId,
      sourceSessionId: sessionId,
      target: { providerId: "codex", hostId, workspaceId },
      permission: "workspace",
      taskPrompt: "Reply with exactly OK.",
      acceptanceProfiles: [],
    },
  });
  assert.equal(delegation.status, 201, JSON.stringify(delegation.body));
  const delegationId = delegation.body.delegation.id;
  assert.equal(delegation.body.delegation.sourceSessionId, sessionId);
  assert.equal(
    (await call(`${url}/api/delegations/${delegationId}/dispatch-intent`, {
      method: "POST",
      body: {},
    })).status,
    201,
  );
  assert.equal(
    (await call(`${url}/api/delegations/${delegationId}/dispatch-intent/confirm`, {
      method: "POST",
      body: {},
    })).status,
    200,
  );

  const started = await call(`${url}/api/delegations/${delegationId}/worker`, {
    method: "POST",
    body: { taskPrompt: "Reply with exactly OK.", mode: "semi-auto" },
  });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const executionId = started.body.execution.executionId;

  const snapshot = await waitFor(async () => {
    const response = await call(
      `${url}/api/delegations/${delegationId}/worker/${executionId}`,
      { timeoutMs: 10_000 },
    );
    if (response.status !== 200) return null;
    if (!["succeeded", "failed", "canceled", "outcome_unknown"].includes(response.body.execution.state)) {
      return null;
    }
    return response.body;
  }, "real worker terminal state");
  assert.equal(snapshot.execution.state, "succeeded", JSON.stringify(snapshot.execution));
  assert.ok(Number(snapshot.worker?.tokensUsed) > 0, "real worker must report tokens used");
  assert.match(String(snapshot.execution.result?.summary ?? ""), /OK/);
  assert.match(
    (
      await call(`${url}/api/delegations/${delegationId}/worker/${executionId}/logs?stream=result`)
    ).body.text,
    /^worker-result-v1\n/,
  );

  const reinjected = await call(
    `${url}/api/delegations/${delegationId}/worker/${executionId}/reinject`,
    { method: "POST", timeoutMs: 120_000 },
  );
  assert.equal(reinjected.status, 200, JSON.stringify(reinjected.body));
  assert.equal(reinjected.body.ok, true);
  console.log("reinject mode:", reinjected.body.mode, "turn:", reinjected.body.turnId);

  let lastShapes = "";
  const detail = await waitFor(async () => {
    const response = await call(
      `${url}/api/hosts/${hostId}/sessions/${encodeURIComponent(sessionId)}?turns=5`,
      { timeoutMs: 30_000 },
    );
    if (response.status !== 200) return null;
    const userItems = (response.body.turns ?? [])
      .flatMap((turn) => turn.items ?? [])
      .filter(
        (item) =>
          ["user", "userMessage"].includes(String(item.type)) &&
          String(item.text ?? "").includes("OK"),
      );
    if (userItems.length === 0 && response.status === 200) {
      const shapes = (response.body.turns ?? []).flatMap((turn) =>
        (turn.items ?? []).map((item) => ({
          type: item.type,
          text: String(item.text ?? "").slice(0, 80),
        })),
      );
      const serialized = JSON.stringify(shapes.slice(-6));
      if (serialized !== lastShapes && shapes.length > 0) {
        lastShapes = serialized;
        console.log("main conversation items:", serialized);
      }
    }
    return userItems.length > 0 ? response.body : null;
  }, "summary in the main conversation");
  assert.ok(detail.session, "the main conversation should still exist");

  const continuousDelegation = await call(`${url}/api/delegations`, {
    method: "POST",
    body: {
      sourceAgentId,
      sourceHostId: hostId,
      sourceSessionId: sessionId,
      target: { providerId: "codex", hostId, workspaceId },
      permission: "workspace",
      taskPrompt: "Reply with exactly OK.",
      acceptanceProfiles: [],
    },
  });
  assert.equal(continuousDelegation.status, 201, JSON.stringify(continuousDelegation.body));
  const continuousId = continuousDelegation.body.delegation.id;
  assert.equal(
    (await call(`${url}/api/delegations/${continuousId}/dispatch-intent`, {
      method: "POST",
      body: {},
    })).status,
    201,
  );
  assert.equal(
    (await call(`${url}/api/delegations/${continuousId}/dispatch-intent/confirm`, {
      method: "POST",
      body: {},
    })).status,
    200,
  );
  const supervisor = await call(`${url}/api/worker-supervisor`, {
    method: "POST",
    body: {
      enabled: true,
      maxWorkers: 1,
      maxRuns: 1,
      maxTokens: 1_000_000,
      maxWallMs: 10 * 60_000,
    },
  });
  assert.equal(supervisor.status, 200, JSON.stringify(supervisor.body));

  const continuousSnapshot = await waitFor(async () => {
    const response = await call(`${url}/api/delegations/${continuousId}/worker`);
    if (response.status !== 200) return null;
    return ["succeeded", "failed", "canceled", "outcome_unknown"].includes(
      response.body.execution.state,
    )
      ? response.body
      : null;
  }, "continuous worker terminal state", 300_000);
  assert.equal(
    continuousSnapshot.execution.state,
    "succeeded",
    JSON.stringify(continuousSnapshot.execution),
  );

  await waitFor(async () => {
    const response = await call(
      `${url}/api/hosts/${hostId}/sessions/${encodeURIComponent(sessionId)}?turns=10`,
    );
    if (response.status !== 200) return false;
    const userItems = (response.body.turns ?? [])
      .flatMap((turn) => turn.items ?? [])
      .filter(
        (item) =>
          ["user", "userMessage"].includes(String(item.type)) &&
          String(item.text ?? "").includes("OK"),
      );
    return userItems.length >= 2;
  }, "automatic summary in the main conversation", 240_000);
  await call(`${url}/api/worker-supervisor`, {
    method: "POST",
    body: { enabled: false },
  });

  hub.stdin.write("shutdown\n");
  const exit = await once(hub, "exit");
  assert.equal(exit[0], 0);
  console.log(
    "Real worker reinjection smoke passed: semi-auto and continuous summary return both reached the main conversation.",
  );
} finally {
  if (hub && hub.exitCode === null) hub.kill();
  for (const target of [temp, workspace]) {
    const resolved = await realpath(target);
    assert.equal(path.dirname(resolved), tempBase);
    await rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

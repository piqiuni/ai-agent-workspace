import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-acceptance-runtime-"));
process.env.CODEX_HUB_DATA = path.join(root, "data");
const db = await import("../src/db.js");
const bindings = await import("../src/db/pmBindings.js");
const config = await import("../src/pm/projectDefinitionConfig.js");
const definition = await import("../src/pm/projectDefinition.js");
const initialization = await import("../src/pm/projectDefinitionInit.js");
const history = await import("../src/pm/runHistory.js");
const agents = await import("../src/agents.js");

after(() => {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows SQLite lock */ }
});

function setup(id: string) {
  const repo = path.join(root, id);
  fs.mkdirSync(path.join(repo, ".sovrel"), { recursive: true });
  db.createUser({ id, username: id, passwordHash: "fixture", role: "admin" });
  db.insertHost(id, `${id}-local`, { name: "Local", kind: "local", enabled: true });
  db.insertProject(id, id, "Same display name");
  db.insertWorkspace({ id: `${id}-ws`, userId: id, projectId: id,
    hostId: `${id}-local`, cwd: repo, branch: null, kind: "checkout", parentWorkspaceId: null });
  db.savePathMapping({ userId: id, hostId: `${id}-local`, workspaceId: `${id}-ws`,
    localRoot: repo, hostRoot: repo, state: "verified",
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: os.homedir(), verifiedAt: Date.now(), errorCode: null, error: null });
  bindings.setProjectDefinitionWorkspace(id, id, `${id}-ws`);
  return repo;
}

function snapshot(directory: string): Record<string, string> {
  const result: Record<string, string> = {};
  function visit(relative: string) {
    for (const entry of fs.readdirSync(path.join(directory, relative), { withFileTypes: true })) {
      const filename = path.join(relative, entry.name);
      if (entry.isDirectory()) visit(filename);
      else result[filename] = fs.readFileSync(path.join(directory, filename)).toString("base64");
    }
  }
  visit("");
  return result;
}

test("isolated explicit upgrade preserves legacy bytes and persisted canonical references across rollback", () => {
  const id = "acceptance-upgrade";
  const repo = setup(id);
  const legacy = Buffer.from('{\r\n "schemaVersion":1,"mdRoot":"notes","roadmapPath":"plans/roadmap.md","custom":"keep"\r\n}\r\n');
  fs.writeFileSync(path.join(repo, ".sovrel/pm.json"), legacy);
  fs.mkdirSync(path.join(repo, "notes/issues"), { recursive: true });
  fs.writeFileSync(path.join(repo, "notes/issues/MD-001.md"),
    Buffer.from("\uFEFF---\r\nid: MD-001\r\ntitle: Original\r\nstatus: ready\r\ncustom: retained\r\n---\r\nBody\r\n"));
  const before = snapshot(repo);
  const identity = history.workItemIdentity(id, id, "MD-001");
  const run = history.prepareStartRun(id, identity, { operationId: "upgrade-ref",
    role: "primary", workspaceId: `${id}-ws`, hostId: `${id}-local`, provider: "codex" }, {}).run;
  for (let index = 0; index < 3; index++) {
    assert.equal(config.readProjectDefinitionSource(repo, { id, name: "Same display name" }).source,
      "legacy-pm-v1");
    initialization.previewProjectInitialization(id, id, {}, "preview");
  }
  assert.deepEqual(snapshot(repo), before, "open and preview must perform zero source writes");
  const preview = initialization.previewProjectInitialization(id, id, {}, "upgrade");
  initialization.confirmProjectInitialization(id, id, {}, preview.previewDigest, "upgrade");
  assert.equal(config.readProjectDefinitionSource(repo, { id, name: "Renamed" }).source, "project-v2");
  for (const [filename, bytes] of Object.entries(before)) {
    assert.equal(fs.readFileSync(path.join(repo, filename)).toString("base64"), bytes);
  }
  definition.archiveProjectDefinition(id, id, "acceptance", "archive");
  definition.restoreProjectDefinition(id, id, "restore");
  assert.equal(history.getRunHistory(id, id, run.id).run.canonicalRef, identity.canonicalRef);
  const other = "acceptance-other";
  setup(other);
  assert.notEqual(history.workItemIdentity(other, other, "MD-001").canonicalRef, identity.canonicalRef);
  bindings.upsertProjectPmConfig(id, id, { mode: "github", githubRepo: "owner/repo" });
  assert.notEqual(history.workItemIdentity(id, id, "MD-001").canonicalRef, identity.canonicalRef);
  assert.equal(history.getRunHistory(id, id, run.id).run.canonicalRef, identity.canonicalRef);
  // This is source-file rollback, not execution of a historical application binary.
  const upgraded = snapshot(repo);
  for (const filename of Object.keys(upgraded)) {
    if (!(filename in before)) fs.unlinkSync(path.join(repo, filename));
  }
  assert.deepEqual(snapshot(repo), before);
  assert.equal(config.readProjectDefinitionSource(repo, { id, name: "Renamed" }).source, "legacy-pm-v1");
  assert.equal(history.getRunHistory(id, id, run.id).run.canonicalRef, identity.canonicalRef);
});

test("ten concurrent session writes route by host and disconnected uncertain writes never replay", async () => {
  const userId = "acceptance-concurrency";
  setup(userId);
  const connectors = Array.from({ length: 2 }, (_, index) => {
    const agentId = crypto.randomUUID();
    const token = crypto.randomBytes(20).toString("base64url");
    const instanceId = `pm-acceptance-${index}`;
    db.insertAgent(userId, agentId, `Connector ${index}`, agents.agentTokenHash(token));
    const registered = agents.pollAgentFrames(token, instanceId)!;
    agents.handleAgentFrame(registered.session, { t: "hello",
      instanceId,
      hosts: [{ alias: "host", label: `Host ${index}`, state: "online" }] });
    const hostId = agents.hostIdForAlias(agentId, "host");
    return { agentId, token, instanceId, session: registered.session, hostId,
      transport: agents.agentTransportFor(userId, hostId)! };
  });
  try {
    const pending = Array.from({ length: 10 }, (_, index) =>
      connectors[index % 2].transport.request("turn/start",
        { threadId: `session-${index}`, input: [{ type: "text", text: `write-${index}` }] }, 60_000)
        .then(value => ({ value, error: null }), error => ({ value: null, error: error as Error })));
    const batches = connectors.map(connector =>
      agents.pollAgentFrames(connector.token, connector.instanceId)!.frames.filter(frame => frame.t === "rpc"));
    assert.deepEqual(batches.map(batch => batch.length), [5, 5]);
    const sessions = batches.flat().map(frame =>
      (frame.params as { threadId: string }).threadId);
    assert.equal(new Set(sessions).size, 10);
    // One host confirms its writes, the other disappears after dispatch.
    for (const frame of batches[0].toReversed()) {
      assert.equal(frame.hostId, connectors[0].hostId);
      agents.handleAgentFrame(connectors[0].session, { t: "rpcResult",
        hostId: connectors[0].hostId, id: frame.id,
        result: { threadId: (frame.params as { threadId: string }).threadId } });
    }
    agents.dropAgentSocket(connectors[1].agentId, connectors[1].session);
    const outcomes = await Promise.all(pending);
    outcomes.forEach((outcome, index) => {
      if (index % 2 === 0) assert.deepEqual(outcome.value, { threadId: `session-${index}` });
      else assert.match(outcome.error!.message, /agent disconnected/);
    });
    const reconnect = agents.pollAgentFrames(connectors[1].token, connectors[1].instanceId)!;
    agents.handleAgentFrame(reconnect.session, { t: "hello",
      instanceId: connectors[1].instanceId,
      hosts: [{ alias: "host", label: "Reconnected", state: "online" }] });
    assert.equal(agents.pollAgentFrames(connectors[1].token, connectors[1].instanceId)!.frames
      .filter(frame => frame.t === "rpc").length, 0);
    assert.equal(agents.pollAgentFrames(connectors[0].token, connectors[0].instanceId)!.frames
      .filter(frame => frame.t === "rpc").length, 0);
    // A late acknowledgement from the dead connection cannot confirm a new request.
    const fresh = agents.agentTransportFor(userId, connectors[1].hostId)!;
    const next = fresh.request("thread/read", { threadId: "fresh-session" }, 60_000);
    const [frame] = agents.pollAgentFrames(connectors[1].token, connectors[1].instanceId)!.frames.filter(row => row.t === "rpc");
    agents.handleAgentFrame(connectors[1].session, { t: "rpcResult",
      hostId: connectors[1].hostId, id: frame.id, result: { stale: true } });
    agents.handleAgentFrame(reconnect.session, { t: "rpcResult",
      hostId: connectors[1].hostId, id: frame.id, result: { fresh: true } });
    assert.deepEqual(await next, { fresh: true });
  } finally {
    for (const connector of connectors) agents.dropAgentSocket(connector.agentId);
  }
});

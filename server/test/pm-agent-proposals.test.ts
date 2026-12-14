import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-agent-"));
process.env.CODEX_HUB_DATA = path.join(root, "data");
const db = await import("../src/db.js");
const bindings = await import("../src/db/pmBindings.js");
const initialization = await import("../src/pm/projectDefinitionInit.js");
const agent = await import("../src/pm/agentProposals.js");
after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* SQLite lock */ } });

function fixture(id: string) {
  const repo = path.join(root, id);
  fs.mkdirSync(repo);
  db.createUser({ id, username: id, passwordHash: "test", role: "admin" });
  db.insertProject(id, id, id);
  db.insertHost(id, `h-${id}`, { kind: "local", name: "Local", enabled: true });
  const workspaceId = `w-${id}`;
  db.insertWorkspace({ id: workspaceId, userId: id, projectId: id, hostId: `h-${id}`,
    cwd: repo, branch: null, kind: "checkout", parentWorkspaceId: null });
  db.savePathMapping({ userId: id, hostId: `h-${id}`, workspaceId, localRoot: repo, hostRoot: repo,
    state: "verified", platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: "sensitive", homePath: os.homedir(), verifiedAt: Date.now(), error: null, errorCode: null });
  bindings.setProjectDefinitionWorkspace(id, id, workspaceId);
  const preview = initialization.previewProjectInitialization(id, id, {}, "init");
  initialization.confirmProjectInitialization(id, id, {}, preview.previewDigest, "init");
  return { id, repo };
}
const input = (provider = "codex") => ({ provider, intent: "breakdown",
  actions: [{ kind: "create", input: { title: "Private task", body: "SECRET_BODY",
    ownerFiles: ["server/private.ts"], dod: ["Human verification"] } }] });
const confirm = (proposal: { id: string; digest: string }) =>
  ({ proposalId: proposal.id, digest: proposal.digest, confirm: true });
function files(rootPath: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of fs.readdirSync(rootPath, { withFileTypes: true })) {
    const target = path.join(rootPath, entry.name);
    if (entry.isDirectory()) for (const [name, value] of Object.entries(files(target))) {
      result[`${entry.name}/${name}`] = value;
    }
    else result[entry.name] = fs.readFileSync(target).toString("base64");
  }
  return result;
}

test("query, preview and cancel preserve all source bytes and do not initialize audit storage", async () => {
  const f = fixture("zero-write"), before = files(f.repo);
  assert.equal((await agent.queryAgentProject(f.id, f.id)).executionAuthority, "none");
  const preview = await agent.previewAgentProposal(f.id, f.id, input());
  assert.equal(preview.executionAuthority, "proposal_only");
  agent.cancelAgentProposal(f.id, f.id, preview.id);
  assert.deepEqual(agent.agentProposalAudit(f.id, f.id), []);
  assert.deepEqual(files(f.repo), before);
  await assert.rejects(agent.confirmAgentProposal(f.id, f.id, confirm(preview)), { code: "proposal_expired" });
});

test("both providers require confirmation, duplicate confirms dispatch once and audits redact content", async () => {
  for (const provider of ["codex", "claude-code"]) {
    const f = fixture(`provider-${provider}`);
    const proposal = await agent.previewAgentProposal(f.id, f.id, input(provider));
    assert.equal(proposal.provider, provider);
    const receipt = await agent.confirmAgentProposal(f.id, f.id, confirm(proposal));
    assert.equal(receipt.outcome, "completed");
    assert.deepEqual(await agent.confirmAgentProposal(f.id, f.id, confirm(proposal)), receipt);
    const query = await agent.queryAgentProject(f.id, f.id);
    assert.equal(query.items.length, 1);
    assert.equal(query.items[0]?.status, "inbox");
    assert.equal(query.items[0]?.dod[0]?.checked, false);
    const audit = JSON.stringify(agent.agentProposalAudit(f.id, f.id));
    for (const secret of ["Private task", "SECRET_BODY", "private.ts", f.repo]) assert.ok(!audit.includes(secret));
  }
});

test("content changes and expiry require a fresh proposal, with no task creation", async () => {
  const f = fixture("stale");
  const proposal = await agent.previewAgentProposal(f.id, f.id, input());
  fs.appendFileSync(path.join(f.repo, "docs/PROJECT.md"), "\nExternal change\n");
  // Project document changes are outside the WorkItem revision set; task source changes are fenced.
  const fresh = await agent.previewAgentProposal(f.id, f.id, input());
  const first = await agent.confirmAgentProposal(f.id, f.id, confirm(fresh));
  assert.equal(first.outcome, "completed");
  await assert.rejects(agent.confirmAgentProposal(f.id, f.id, confirm(proposal)), { code: "revision_conflict" });
  const expires = await agent.previewAgentProposal(f.id, f.id, input());
  const realNow = Date.now;
  try {
    Date.now = () => expires.expiresAt + 1;
    await assert.rejects(agent.confirmAgentProposal(f.id, f.id, confirm(expires)), { code: "proposal_expired" });
  } finally { Date.now = realNow; }
  assert.equal((await agent.queryAgentProject(f.id, f.id)).items.length, 1);
});

test("forbidden acceptance, status, executable paths and unsupported provider are rejected", async () => {
  const f = fixture("validation");
  for (const value of [
    input("unknown"), { ...input(), token: "SECRET" },
    { provider: "codex", intent: "acceptance", actions: [{ kind: "update", ref: "md:x", patch: { status: "done" } }] },
    { provider: "codex", intent: "document", actions: [{ kind: "document-proposal", path: "../outside.md", after: "x" }] },
  ]) await assert.rejects(agent.previewAgentProposal(f.id, f.id, value), { code: "validation_failed" });
  assert.equal((await agent.queryAgentProject(f.id, f.id)).items.length, 0);
});

test("revoking host authority blocks a previously reviewed proposal", async () => {
  const f = fixture("revoked");
  const proposal = await agent.previewAgentProposal(f.id, f.id, input());
  db.updateHost(f.id, `h-${f.id}`, { kind: "local", name: "Local", enabled: false });
  await assert.rejects(agent.confirmAgentProposal(f.id, f.id, confirm(proposal)));
  assert.equal(fs.existsSync(path.join(f.repo, "docs/issues")), false);
});

test("unknown worktree outcome is fenced durably and never retried", async () => {
  const f = fixture("unknown");
  const created = await agent.previewAgentProposal(f.id, f.id, input());
  const first = await agent.confirmAgentProposal(f.id, f.id, confirm(created));
  const ref = first.results[0]!.ref!;
  let calls = 0;
  const deps = { createWorktree: async () => { calls++; throw new Error("SECRET_FAILURE"); } };
  const proposal = await agent.previewAgentProposal(f.id, f.id, { provider: "codex",
    intent: "schedule", actions: [{ kind: "prepare-work", ref, mode: "worktree" }] }, deps);
  const receipt = await agent.confirmAgentProposal(f.id, f.id, confirm(proposal), deps);
  assert.equal(receipt.outcome, "outcome_unknown");
  await assert.rejects(agent.confirmAgentProposal(f.id, f.id, confirm(proposal), deps),
    { code: "operation_outcome_unknown" });
  assert.equal(calls, 1);
  assert.ok(!JSON.stringify(receipt).includes("SECRET_FAILURE"));
});

test("simultaneous confirmation dispatches only one operation", async () => {
  const f = fixture("parallel");
  const proposal = await agent.previewAgentProposal(f.id, f.id, input());
  const attempts = await Promise.allSettled([
    agent.confirmAgentProposal(f.id, f.id, confirm(proposal)),
    agent.confirmAgentProposal(f.id, f.id, confirm(proposal)),
  ]);
  assert.ok(attempts.some(result => result.status === "fulfilled"));
  assert.equal((await agent.queryAgentProject(f.id, f.id)).items.length, 1);
});

test("schedule preview shows original fields and proposed tasks participate in file conflicts", async () => {
  const f = fixture("diff");
  const created = await agent.previewAgentProposal(f.id, f.id, input());
  const receipt = await agent.confirmAgentProposal(f.id, f.id, confirm(created));
  const proposal = await agent.previewAgentProposal(f.id, f.id, { ...input(),
    actions: [
      { kind: "update", ref: receipt.results[0]!.ref, patch: { dueDate: "2027-01-01" } },
      ...input().actions,
    ] });
  assert.equal(proposal.actions[0]!.kind, "update");
  assert.deepEqual(proposal.actions[0]!.kind === "update" && proposal.actions[0]!.before, { dueDate: null });
  assert.ok(proposal.conflicts.length > 0);
});

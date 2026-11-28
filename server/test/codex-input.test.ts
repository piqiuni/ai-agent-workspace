import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "workspace-codex-input-"));
process.env.CODEX_HUB_DATA = temp;
const { db, createUser, insertHost } = await import("../src/db.js");
const { RpcError } = await import("../src/rpc/transport.js");
const {
  assertStructuredApprovalOwner,
  codexInputStatus,
  handoffCodexInput,
  registerManagedCodexInput,
  withCodexInput,
} = await import("../src/codexInput.js");

test.after(async () => {
  db.close();
  const target = await realpath(temp);
  assert.equal(path.dirname(target), tempBase);
  assert.match(path.basename(target), /^workspace-codex-input-/);
  await rm(target, { recursive: true, force: true });
});

test("managed Codex input handoff fences all competing work and refuses ambiguous state", async () => {
  createUser({ id: "a", username: "owner-a", passwordHash: "fixture", role: "member" });
  createUser({ id: "b", username: "owner-b", passwordHash: "fixture", role: "member" });
  const host = insertHost("a", "host-a", { name: "A", kind: "local" });
  const otherHost = insertHost("b", "host-b", { name: "B", kind: "local" });
  const thread = "thread-a";
  registerManagedCodexInput(host, thread);
  assert.equal(codexInputStatus(otherHost, thread).managed, false);
  assert.equal(codexInputStatus({ ...host, userId: "b" }, thread).managed, false);
  const idle = { activeTurn: false, pendingApprovals: false, queuedInput: false };
  for (const key of Object.keys(idle)) {
    await assert.rejects(
      handoffCodexInput(host, thread, "structured", "pty", async () => ({ ...idle, [key]: true })),
      /work or approval is pending/,
    );
  }
  await assert.rejects(
    handoffCodexInput(host, thread, "structured", "pty", async () => { throw new Error("offline"); }),
    /offline/,
  );

  const check = Promise.withResolvers<typeof idle>();
  const switching = handoffCodexInput(host, thread, "structured", "pty", () => check.promise);
  await assert.rejects(withCodexInput(host, thread, "structured", async () => assert.fail()), /busy/);
  assert.throws(() => assertStructuredApprovalOwner(host, thread), /control is changing/);
  check.resolve(idle);
  await switching;
  assert.deepEqual(codexInputStatus(host, thread), { managed: true, channel: "pty", state: "ready" });
  assert.throws(() => assertStructuredApprovalOwner(host, thread), /Another channel/);
  assert.equal(
    await withCodexInput(host, thread, "pty", (dispatch) => dispatch(async () => "pty write")),
    "pty write",
  );
  await handoffCodexInput(host, thread, "pty", "structured", async () => idle);
  assert.doesNotThrow(() => assertStructuredApprovalOwner(host, thread));

  await assert.rejects(withCodexInput(host, thread, "structured", (dispatch) => dispatch(async () => {
    throw new RpcError("turn/start", "definitely rejected", -32602);
  })), /definitely rejected/);
  assert.equal(codexInputStatus(host, thread).state, "ready");

  await assert.rejects(withCodexInput(host, thread, "structured", (dispatch) => dispatch(async () => {
    throw new RpcError("turn/start", "connection lost");
  })), { code: "operation_outcome_unknown" });
  await assert.rejects(
    handoffCodexInput(host, thread, "structured", "pty", async () => assert.fail()),
    { code: "operation_outcome_unknown" },
  );
  const row = db.prepare("SELECT unresolved_operation FROM codex_input_ownership WHERE host_id = ?").get(host.id);
  assert.match(String(row?.unresolved_operation), /^[0-9a-f-]{36}$/);
});

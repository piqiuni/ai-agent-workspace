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
  inspectCodexHandoffState,
  registerManagedCodexInput,
  withCodexInput,
} = await import("../src/codexInput.js");
import type { CodexHandoffConnection } from "../src/codexInput.js";

function handoffConnection(options: {
  status?: unknown;
  pages?: Array<{ data: unknown[]; nextCursor: string | null }>;
  pending?: Array<{ params: Record<string, unknown> }>;
  beforeRead?: () => Promise<void>;
} = {}): CodexHandoffConnection {
  const pages = [...(options.pages ?? [{ data: [], nextCursor: null }])];
  return {
    async request<T>(method: string): Promise<T> {
      if (method === "thread/read") {
        await options.beforeRead?.();
        return {
          thread: {
            id: "thread-a",
            status: options.status ?? { type: "idle" },
          },
        } as T;
      }
      assert.equal(method, "thread/queue/list");
      return (pages.shift() ?? { data: [], nextCursor: null }) as T;
    },
    listPendingRequests: () => options.pending ?? [],
  };
}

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
  await assert.rejects(
    handoffCodexInput(host, thread, "structured", "pty", handoffConnection({
      status: { type: "active", activeFlags: [] },
    })),
    /work or approval is pending/,
  );
  await assert.rejects(
    handoffCodexInput(host, thread, "structured", "pty", handoffConnection({
      pending: [{ params: { threadId: thread } }],
    })),
    /work or approval is pending/,
  );
  await assert.rejects(
    handoffCodexInput(host, thread, "structured", "pty", handoffConnection({
      pages: [{ data: [{ id: "queued" }], nextCursor: null }],
    })),
    /work or approval is pending/,
  );
  await assert.rejects(
    handoffCodexInput(host, thread, "structured", "pty", {
      async request() { throw new Error("offline"); },
      listPendingRequests: () => [],
    }),
    /offline/,
  );
  await assert.rejects(
    inspectCodexHandoffState(handoffConnection({ status: { type: "notLoaded" } }), thread),
    /not loaded or has an unknown status/,
  );
  assert.deepEqual(await inspectCodexHandoffState(handoffConnection({
    status: { type: "active", activeFlags: ["waitingOnApproval"] },
  }), thread), {
    activeTurn: true,
    pendingApprovals: true,
    queuedInput: false,
  });
  assert.deepEqual(await inspectCodexHandoffState(handoffConnection({
      pages: [
        { data: [], nextCursor: "page-2" },
        { data: [{ id: "queued" }], nextCursor: null },
      ],
    }), thread), {
    activeTurn: false,
    pendingApprovals: false,
    queuedInput: true,
  });

  const check = Promise.withResolvers<void>();
  const switching = handoffCodexInput(host, thread, "structured", "pty", handoffConnection({
    beforeRead: () => check.promise,
  }));
  await assert.rejects(withCodexInput(host, thread, "structured", async () => assert.fail()), /busy/);
  assert.throws(() => assertStructuredApprovalOwner(host, thread), /control is changing/);
  check.resolve();
  await switching;
  assert.deepEqual(codexInputStatus(host, thread), { managed: true, channel: "pty", state: "ready" });
  assert.throws(() => assertStructuredApprovalOwner(host, thread), /Another channel/);
  assert.equal(
    await withCodexInput(host, thread, "pty", (dispatch) => dispatch(async () => "pty write")),
    "pty write",
  );
  await handoffCodexInput(host, thread, "pty", "structured", handoffConnection());
  assert.doesNotThrow(() => assertStructuredApprovalOwner(host, thread));

  await assert.rejects(withCodexInput(host, thread, "structured", (dispatch) => dispatch(async () => {
    throw new RpcError("turn/start", "definitely rejected", -32602);
  })), /definitely rejected/);
  assert.equal(codexInputStatus(host, thread).state, "ready");

  await assert.rejects(withCodexInput(host, thread, "structured", (dispatch) => dispatch(async () => {
    throw new RpcError("turn/start", "connection lost");
  })), { code: "operation_outcome_unknown" });
  await assert.rejects(
    handoffCodexInput(host, thread, "structured", "pty", {
      async request() { assert.fail("must not inspect while a write outcome is unknown"); },
      listPendingRequests: () => [],
    }),
    { code: "operation_outcome_unknown" },
  );
  const row = db.prepare("SELECT unresolved_operation FROM codex_input_ownership WHERE host_id = ?").get(host.id);
  assert.match(String(row?.unresolved_operation), /^[0-9a-f-]{36}$/);
});

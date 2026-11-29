import assert from "node:assert/strict";
import test from "node:test";

import { describeWorkspaceVerification } from "../src/lib/workspaceVerification";
import type { Host, Workspace } from "../src/lib/api";

function host(overrides: Partial<Host> = {}): Host {
  return {
    id: "host-1",
    name: "Fixture host",
    kind: "ssh",
    status: "online",
    enabled: true,
    lastSeenAt: null,
    error: null,
    serverVersion: null,
    ...overrides,
  };
}

function workspace(verification: Workspace["verification"] = null): Workspace {
  return {
    id: "workspace-1",
    projectId: "project-1",
    hostId: "host-1",
    cwd: "/srv/repo",
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
    verification,
  };
}

function mapping(overrides: Partial<NonNullable<Workspace["verification"]>> = {}) {
  return {
    id: "map-1",
    hostId: "host-1",
    workspaceId: "workspace-1",
    localRoot: null,
    hostRoot: "/srv/repo",
    state: "verified",
    platform: "posix",
    caseSensitivity: "sensitive",
    homePath: "/home/dev",
    verifiedAt: 1,
    errorCode: null,
    error: null,
    ...overrides,
  };
}

test("missing Host cannot offer path verification", () => {
  const view = describeWorkspaceVerification(undefined, workspace());
  assert.equal(view.state, "missing_host");
  assert.equal(view.label, "Host missing");
  assert.equal(view.canVerify, false);
});

test("WS and Agent Hosts are visibly unsupported", () => {
  for (const kind of ["ws", "agent"] as const) {
    const view = describeWorkspaceVerification(host({ kind }), workspace());
    assert.equal(view.state, "unsupported");
    assert.equal(view.label, "Unsupported");
    assert.equal(view.canVerify, false);
  }
});

test("disabled Host cannot verify a path", () => {
  const view = describeWorkspaceVerification(
    host({ kind: "local", status: "disabled", enabled: false }),
    workspace(),
  );
  assert.equal(view.state, "disabled");
  assert.equal(view.canVerify, false);
});

test("SSH Host remains verifiable while offline and explains the state", () => {
  const view = describeWorkspaceVerification(host({ status: "offline" }), workspace());
  assert.equal(view.state, "unverified");
  assert.equal(view.tone, "warn");
  assert.equal(view.canVerify, true);
  assert.match(view.detail ?? "", /SSH Host is offline/);
});

test("verified mapping reports the Host root", () => {
  const view = describeWorkspaceVerification(host(), workspace(mapping()));
  assert.equal(view.state, "verified");
  assert.equal(view.tone, "ok");
  assert.equal(view.canVerify, true);
  assert.equal(workspace(mapping()).verification?.hostRoot, "/srv/repo");
});

test("failed mapping keeps the adapter error visible", () => {
  const view = describeWorkspaceVerification(
    host(),
    workspace(
      mapping({
        state: "failed",
        hostRoot: null,
        verifiedAt: null,
        errorCode: "path_unverified",
        error: "workspace root does not exist as a directory on this host",
      }),
    ),
  );
  assert.equal(view.state, "failed");
  assert.equal(view.tone, "bad");
  assert.equal(view.canVerify, true);
  assert.match(view.detail ?? "", /^path_unverified: /);
});

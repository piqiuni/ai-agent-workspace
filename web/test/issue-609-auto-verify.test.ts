import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ApiError,
  api,
  type Host,
  type PathMapping,
  type Workspace,
} from "../src/lib/api";
import {
  describeWorkspaceVerification,
  localizedWorkspaceError,
  workspaceLaunchGate,
} from "../src/lib/workspaceVerification";
import {
  canAutoVerifyWorkspace,
  isWorkspaceVerifying,
  setWorkspaceStateAuthUser,
  subscribeVerifyingWorkspaces,
  triggerBackgroundWorkspaceVerify,
  verifyWorkspaceAndRefresh,
} from "../src/lib/workspaceState";
import { setLocale, tNow } from "../src/i18n/store";

Object.assign(globalThis, { React });
setLocale("en-US");

const { WorkspaceDirectoryPreview } = await import(
  "../src/components/rail/WorkspaceDirectoryPreview"
);
const { WorkspacePathVerification } = await import(
  "../src/views/settings/projects/WorkspacePathVerification"
);

function makeHost(overrides: Partial<Host> = {}): Host {
  return {
    id: "ssh-1",
    name: "Remote Dev",
    kind: "ssh",
    status: "online",
    hostReachable: true,
    enabled: true,
    lastSeenAt: null,
    error: null,
    serverVersion: null,
    ...overrides,
  };
}

function makeWorkspace(
  id: string,
  hostId: string,
  cwd: string,
  verification: Workspace["verification"] = null,
  verificationContext: Workspace["verificationContext"] = null,
): Workspace {
  return {
    id,
    projectId: null,
    hostId,
    cwd,
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
    verification,
    verificationContext,
  };
}

function makeMapping(
  ws: Workspace,
  state: PathMapping["state"],
  overrides: Partial<PathMapping> = {},
): PathMapping {
  return {
    id: `map-${ws.id}`,
    hostId: ws.hostId,
    workspaceId: ws.id,
    localRoot: null,
    hostRoot: state === "verified" ? ws.cwd : null,
    state,
    platform: "posix",
    caseSensitivity: "sensitive",
    homePath: "/home/dev",
    verifiedAt: state === "verified" ? 1 : null,
    errorCode: state === "failed" ? "path_unverified" : null,
    error: state === "failed" ? "missing" : null,
    ...overrides,
  };
}

test("Issue #609 launch gate allows transparent auto-verify on online hosts and fails closed on genuine errors", () => {
  const onlineSsh = makeHost();
  const onlineLocal = makeHost({ id: "local-1", name: "Local", kind: "local" });
  const offlineSsh = makeHost({ status: "offline", hostReachable: false });
  const authSsh = makeHost({ status: "auth-required", hostReachable: false });

  const wsSsh = makeWorkspace("ws-ssh", onlineSsh.id, "/srv/app");
  const wsLocal = makeWorkspace("ws-local", onlineLocal.id, "/work/app");

  // Online SSH & local unverified -> transparent autoVerify, NOT blocked
  assert.deepEqual(workspaceLaunchGate(onlineSsh, wsSsh), {
    blocked: false,
    autoVerify: true,
    message: null,
  });
  assert.deepEqual(workspaceLaunchGate(onlineLocal, wsLocal), {
    blocked: false,
    autoVerify: true,
    message: null,
  });

  // Offline / auth-required -> blocked
  assert.equal(workspaceLaunchGate(offlineSsh, wsSsh).blocked, true);
  assert.equal(workspaceLaunchGate(authSsh, wsSsh).blocked, true);

  // Permission denied -> blocked with clear permission message
  const wsDenied = makeWorkspace(
    "ws-denied",
    onlineSsh.id,
    "/srv/secret",
    makeMapping(wsSsh, "failed", { errorCode: "permission_denied" }),
  );
  const deniedGate = workspaceLaunchGate(onlineSsh, wsDenied);
  assert.equal(deniedGate.blocked, true);
  assert.equal(deniedGate.autoVerify, false);
  assert.match(deniedGate.message ?? "", /Permission denied/);

  // Missing directory -> blocked
  const wsMissing = makeWorkspace(
    "ws-missing",
    onlineSsh.id,
    "/srv/missing",
    makeMapping(wsSsh, "failed", { errorCode: "path_unverified" }),
  );
  assert.equal(workspaceLaunchGate(onlineSsh, wsMissing).blocked, true);

  // Bilingual error localization for permission_denied and host_auth_required
  setLocale("zh-CN");
  const zhDenied = localizedWorkspaceError(
    new ApiError(403, "raw EACCES", "permission_denied"),
    tNow,
  );
  assert.match(zhDenied, /权限/);
  const zhAuth = localizedWorkspaceError(
    new ApiError(409, "raw ssh auth", "host_auth_required"),
    tNow,
  );
  assert.match(zhAuth, /认证/);
  setLocale("en-US");
});

test("Issue #609 genuine failure UI displays clear error and Retry action while keeping manual re-verify on verified workspaces", () => {
  const onlineSsh = makeHost();
  const base = makeWorkspace("ws-denied-ui", onlineSsh.id, "/srv/secret");
  const deniedWs = {
    ...base,
    verification: makeMapping(base, "failed", { errorCode: "permission_denied" }),
  };
  const verifiedWs = {
    ...base,
    verification: makeMapping(base, "verified"),
  };

  setLocale("zh-CN");
  const previewHtml = renderToStaticMarkup(
    createElement(WorkspaceDirectoryPreview, {
      workspaceId: deniedWs.id,
      hostId: deniedWs.hostId,
      hostName: onlineSsh.name,
      cwd: deniedWs.cwd,
      autoLoad: false,
      verificationState: "failed",
      verificationContext: {
        state: "failed",
        reasonCode: "permission_denied",
        verifiedHostId: null,
        verifiedHostName: null,
        conflictingWorkspaceId: null,
      },
    }),
  );
  assert.match(previewHtml, /权限不足/);
  assert.match(previewHtml, /重试/);
  assert.match(previewHtml, /data-workspace-verify="ws-denied-ui"/);

  const settingsDeniedHtml = renderToStaticMarkup(
    createElement(WorkspacePathVerification, {
      workspace: deniedWs,
      host: onlineSsh,
      verifyingWorkspaceId: null,
      onVerify: () => {},
    }),
  );
  assert.match(settingsDeniedHtml, /权限不足/);
  assert.match(settingsDeniedHtml, /重试/);

  // Manual re-verify remains available on already-verified workspaces
  const settingsVerifiedHtml = renderToStaticMarkup(
    createElement(WorkspacePathVerification, {
      workspace: verifiedWs,
      host: onlineSsh,
      verifyingWorkspaceId: null,
      onVerify: () => {},
    }),
  );
  assert.match(settingsVerifiedHtml, /data-settings-workspace-verify="ws-denied-ui"/);
  assert.doesNotMatch(
    settingsVerifiedHtml,
    /data-settings-workspace-verify="ws-denied-ui"[^>]*disabled/,
  );
  setLocale("en-US");

  const view = describeWorkspaceVerification(onlineSsh, deniedWs);
  assert.equal(view.state, "failed");
  assert.equal(view.reasonCode, "permission_denied");
  assert.equal(view.canVerify, true);
});

test("Issue #609 client verifyWorkspaceAndRefresh deduplicates concurrent probes and isolates auth epochs", async () => {
  const originalVerify = api.verifyWorkspace;
  const originalWorkspaces = api.workspaces;
  let verifyCalls = 0;
  let release!: (value: { workspace: Workspace; verification: PathMapping }) => void;

  const observedVerifying: boolean[] = [];
  const unsubscribe = subscribeVerifyingWorkspaces((ids) => {
    observedVerifying.push(ids.has("ws-sf"));
  });

  try {
    setWorkspaceStateAuthUser("issue-609-user-a");
    const ws = makeWorkspace("ws-sf", "ssh-1", "/srv/sf");
    const verified: Workspace = {
      ...ws,
      verification: makeMapping(ws, "verified"),
    };

    api.verifyWorkspace = () => {
      verifyCalls += 1;
      return new Promise((resolve) => {
        release = resolve;
      });
    };
    api.workspaces = async () => ({ workspaces: [verified] });

    const p1 = verifyWorkspaceAndRefresh(ws.id);
    const p2 = verifyWorkspaceAndRefresh(ws.id);
    const p3 = triggerBackgroundWorkspaceVerify(ws, makeHost());

    assert.equal(verifyCalls, 1, "concurrent client verifications must be single-flight");
    assert.equal(isWorkspaceVerifying(ws.id), true);

    release({ workspace: verified, verification: verified.verification! });
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(r1.workspace.verification?.state, "verified");
    assert.equal(r2.workspace.verification?.state, "verified");
    assert.equal(r3?.workspace.verification?.state, "verified");
    assert.equal(isWorkspaceVerifying(ws.id), false);
    assert.ok(observedVerifying.includes(true));
    assert.equal(observedVerifying.at(-1), false);

    // Offline host or failed path does not trigger background verify
    assert.equal(
      canAutoVerifyWorkspace(makeHost({ status: "offline", hostReachable: false }), ws),
      false,
    );
    assert.equal(
      canAutoVerifyWorkspace(makeHost(), {
        ...ws,
        verification: makeMapping(ws, "failed", { errorCode: "path_unverified" }),
      }),
      false,
    );
    assert.equal(
      await triggerBackgroundWorkspaceVerify(
        ws,
        makeHost({ status: "offline", hostReachable: false }),
      ),
      null,
    );
    assert.equal(verifyCalls, 1);

    // Auth epoch isolation: switching users while User A's verify is in flight
    // clears verifying state and starts a fresh probe for User B instead of
    // reusing User A's in-flight promise.
    const releases: Array<
      (value: { workspace: Workspace; verification: PathMapping }) => void
    > = [];
    api.verifyWorkspace = () => {
      verifyCalls += 1;
      return new Promise((resolve) => {
        releases.push(resolve);
      });
    };

    const userAPending = verifyWorkspaceAndRefresh(ws.id);
    assert.equal(verifyCalls, 2);
    assert.equal(isWorkspaceVerifying(ws.id), true);

    setWorkspaceStateAuthUser("issue-609-user-b");
    assert.equal(
      isWorkspaceVerifying(ws.id),
      false,
      "auth user transition must clear previous user's verifying state",
    );

    const userBWs = makeWorkspace(ws.id, "ssh-1", "/srv/user-b");
    const userBVerified: Workspace = {
      ...userBWs,
      verification: makeMapping(userBWs, "verified"),
    };
    api.workspaces = async () => ({ workspaces: [userBVerified] });

    const userBPending = verifyWorkspaceAndRefresh(ws.id);
    assert.equal(
      verifyCalls,
      3,
      "User B must start a fresh verification probe rather than reusing User A's promise",
    );
    assert.equal(isWorkspaceVerifying(ws.id), true);

    // Resolve User A's stale probe first; it must not clear User B's verifying state or publish.
    releases[0]!({ workspace: verified, verification: verified.verification! });
    const userAResult = await userAPending;
    assert.equal(userAResult.published, false);
    assert.equal(isWorkspaceVerifying(ws.id), true);

    // Resolve User B's probe cleanly.
    releases[1]!({
      workspace: userBVerified,
      verification: userBVerified.verification!,
    });
    const userBResult = await userBPending;
    assert.equal(userBResult.published, true);
    assert.equal(userBResult.workspace.cwd, "/srv/user-b");
    assert.equal(isWorkspaceVerifying(ws.id), false);
  } finally {
    unsubscribe();
    api.verifyWorkspace = originalVerify;
    api.workspaces = originalWorkspaces;
    setWorkspaceStateAuthUser(null);
  }
});

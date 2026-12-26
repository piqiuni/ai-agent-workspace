import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { setLocale } from "../src/i18n/store";

import {
  describeWorkspaceLocalRoot,
  describeWorkspaceVerification,
  workspaceLaunchGate,
} from "../src/lib/workspaceVerification";
import type { Host, Workspace } from "../src/lib/api";

Object.assign(globalThis, { React });
const { WorkspaceDirectoryPreview } = await import(
  "../src/components/rail/WorkspaceDirectoryPreview"
);
const { ProjectWorkspaceSettings } = await import(
  "../src/views/ProjectWorkspaceSettings"
);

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

test("offline and auth-required Hosts do not offer path verification", () => {
  const view = describeWorkspaceVerification(host({ status: "offline" }), workspace());
  assert.equal(view.state, "host_offline");
  assert.equal(view.tone, "warn");
  assert.equal(view.label, "Host offline");
  assert.equal(view.canVerify, false);
  assert.match(view.detail ?? "", /SSH Host is offline/);
  assert.match(view.detail ?? "", /then run Verify path/);
  assert.doesNotMatch(view.detail ?? "", /when it reconnects/);

  const auth = describeWorkspaceVerification(
    host({ status: "auth-required" }),
    workspace(),
  );
  assert.equal(auth.state, "host_offline");
  assert.equal(auth.tone, "warn");
  assert.equal(auth.label, "Host sign-in required");
  assert.equal(auth.canVerify, false);
  assert.match(auth.detail ?? "", /requires sign-in/);
});

test("verified mapping reports the Host root", () => {
  const view = describeWorkspaceVerification(host(), workspace(mapping()));
  assert.equal(view.state, "verified");
  assert.equal(view.tone, "ok");
  assert.equal(view.canVerify, true);
  assert.equal(workspace(mapping()).verification?.hostRoot, "/srv/repo");
});

test("localRoot is shown only for a verified local mapping", () => {
  const localHost = host({ kind: "local" });
  const localMapping = mapping({ localRoot: "/home/dev/repo" });
  assert.deepEqual(
    describeWorkspaceLocalRoot(localHost, workspace(localMapping)),
    { state: "value", value: "/home/dev/repo" },
  );
  assert.deepEqual(
    describeWorkspaceLocalRoot(localHost, workspace(mapping({
      state: "failed",
      localRoot: "/home/dev/repo",
      hostRoot: null,
    }))),
    { state: "unmapped", value: null },
  );
  assert.deepEqual(describeWorkspaceLocalRoot(localHost, workspace()), {
    state: "unmapped",
    value: null,
  });
});

test("remote Hosts never present localRoot as applicable", () => {
  for (const kind of ["ssh", "ws", "agent"] as const) {
    assert.deepEqual(
      describeWorkspaceLocalRoot(host({ kind }), workspace(mapping({
        localRoot: "/home/dev/repo",
      }))),
      { state: "remote", value: null },
    );
  }
});

test("a persisted verified mapping becomes blocked by an offline Host", () => {
  const view = describeWorkspaceVerification(
    host({ status: "offline" }),
    workspace(mapping()),
  );
  assert.equal(view.state, "host_offline");
  assert.equal(view.tone, "warn");
  assert.equal(view.canVerify, false);
  assert.match(view.detail ?? "", /Last verified result/);
});

test("failed mapping distinguishes a missing path without exposing raw scope errors", () => {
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
  assert.equal(view.state, "missing_path");
  assert.equal(view.tone, "bad");
  assert.equal(view.canVerify, true);
  assert.doesNotMatch(view.detail ?? "", /path_unverified:/);
  assert.doesNotMatch(view.detail ?? "", /workspace root has not been verified/);
});

test("session launch auto-verifies unverified online Workspaces and blocks genuine failures", () => {
  assert.equal(workspaceLaunchGate(host(), workspace(mapping())).blocked, false);
  assert.equal(workspaceLaunchGate(host(), workspace(mapping())).autoVerify, false);
  assert.equal(workspaceLaunchGate(host(), null).blocked, false);

  const unverifiedOnline = workspaceLaunchGate(host(), workspace());
  assert.equal(unverifiedOnline.blocked, false);
  assert.equal(unverifiedOnline.autoVerify, true);

  const unverifiedOffline = workspaceLaunchGate(
    host({ status: "offline" }),
    workspace(),
  );
  assert.equal(unverifiedOffline.blocked, true);
  assert.equal(unverifiedOffline.autoVerify, false);
  assert.match(unverifiedOffline.message ?? "", /not ready for a session/);
  assert.match(unverifiedOffline.message ?? "", /Host offline/);

  const failed = workspaceLaunchGate(
    host(),
    workspace(
      mapping({
        state: "failed",
        hostRoot: null,
        verifiedAt: null,
        errorCode: "path_unverified",
        error: "workspace root does not exist",
      }),
    ),
  );
  assert.equal(failed.blocked, true);
  assert.equal(failed.autoVerify, false);
  assert.match(failed.message ?? "", /Path not found/);
  assert.doesNotMatch(failed.message ?? "", /workspace root has not been verified/);
});

test("disabled and unsupported Hosts block session Workspaces with the reason", () => {
  const disabled = workspaceLaunchGate(
    host({ kind: "local", status: "disabled", enabled: false }),
    workspace(),
  );
  assert.equal(disabled.blocked, true);
  assert.match(disabled.message ?? "", /Enable this Host/);

  const ws = workspaceLaunchGate(host({ kind: "ws" }), workspace());
  assert.equal(ws.blocked, true);
  assert.match(ws.message ?? "", /do not report verified workspace paths/);
});

test("WorkspaceDirectoryPreview shows unverified explanation and Verify path button", () => {
  setLocale("zh-CN");
  const zhHtml = renderToStaticMarkup(
    createElement(WorkspaceDirectoryPreview, {
      workspaceId: "workspace-1",
      hostId: "host-1",
      cwd: "/srv/repo",
      autoLoad: false,
      verificationState: "unverified",
      onToggleWarning: () => {},
    }),
  );
  assert.match(zhHtml, /验证路径/);
  assert.match(zhHtml, /忽略提示/);
  assert.match(zhHtml, /data-workspace-verify="workspace-1"/);
  assert.match(zhHtml, /网关尚未确认此目录/);

  setLocale("en-US");
  const enHtml = renderToStaticMarkup(
    createElement(WorkspaceDirectoryPreview, {
      workspaceId: "workspace-1",
      hostId: "host-1",
      cwd: "/srv/repo",
      autoLoad: false,
      verificationState: "unverified",
    }),
  );
  assert.match(enHtml, /Verify path/);
  assert.match(enHtml, /Ignore only hides the badge/);
});

test("ProjectWorkspaceSettings displays verification status and Verify path action", () => {
  setLocale("zh-CN");
  const html = renderToStaticMarkup(
    createElement(ProjectWorkspaceSettings, {
      hosts: [host()],
      projects: [{ id: "project-1", name: "Repo", roots: [], workspaces: [] }],
      onProjectsChange: () => {},
      initialWorkspaces: [workspace(null), { ...workspace(mapping()), id: "workspace-2", cwd: "/srv/ok" }],
    }),
  );
  assert.match(html, /未验证/);
  assert.match(html, /已验证/);
  assert.match(html, /data-workspace-verify="workspace-1"/);
  assert.doesNotMatch(html, /data-workspace-verify="workspace-2"/);
});

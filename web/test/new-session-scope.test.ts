import assert from "node:assert/strict";
import test from "node:test";

import type { Host, LogicalProject, Workspace } from "../src/lib/api";
import { newSessionScope, projectLaunchGate } from "../src/lib/newSessionScope";

const host = (id: string): Host => ({
  id,
  name: id,
  kind: "ssh",
  status: "online",
  lastSeenAt: null,
  error: null,
  serverVersion: null,
});

const workspace = (
  id: string,
  projectId: string | null,
  hostId: string,
  cwd: string,
): Workspace => ({
  id,
  projectId,
  hostId,
  cwd,
  branch: "main",
  kind: "checkout",
  parentWorkspaceId: null,
});

const project: LogicalProject = {
  id: "project-app",
  name: "Shared app",
  workspaces: [
    workspace("workspace-a", "project-app", "host-a", "C:\\work\\app"),
    workspace("workspace-b", "project-app", "host-b", "/srv/app"),
  ],
};

test("project launch scopes hosts and workspaces to the logical project", () => {
  const scope = newSessionScope(
    [project],
    project.id,
    [host("host-a"), host("host-b"), host("unrelated")],
    [
      workspace("workspace-a", "project-app", "host-a", "C:\\work\\app"),
      workspace("workspace-b", "project-app", "host-b", "/srv/app"),
      workspace("workspace-other", "project-other", "unrelated", "/srv/other"),
    ],
  );

  assert.equal(scope.project?.id, project.id);
  assert.deepEqual(scope.hosts.map((entry) => entry.id), ["host-a", "host-b"]);
  assert.deepEqual(
    scope.workspaces.map((entry) => entry.id),
    ["workspace-a", "workspace-b"],
  );
});

test("project launch falls back to its snapshot before the workspace index loads", () => {
  const scope = newSessionScope(
    [project],
    project.id,
    [host("host-a"), host("host-b")],
    [],
  );

  assert.deepEqual(
    scope.workspaces.map((entry) => entry.id),
    ["workspace-a", "workspace-b"],
  );
  assert.deepEqual(scope.hosts.map((entry) => entry.id), ["host-a", "host-b"]);
});

test("the global launcher keeps every host and workspace", () => {
  const allWorkspaces = [
    workspace("workspace-a", "project-app", "host-a", "C:\\work\\app"),
    workspace("workspace-other", "project-other", "unrelated", "/srv/other"),
  ];
  const scope = newSessionScope(
    [project],
    null,
    [host("host-a"), host("unrelated")],
    allWorkspaces,
  );

  assert.equal(scope.project, null);
  assert.equal(scope.hosts.length, 2);
  assert.deepEqual(scope.workspaces, allWorkspaces);
  assert.equal(projectLaunchGate(scope, "").blocked, false);
});

test("a missing project id fails closed instead of widening to every host", () => {
  const scope = newSessionScope(
    [project],
    "project-gone",
    [host("host-a"), host("unrelated")],
    [workspace("workspace-other", "project-other", "unrelated", "/srv/other")],
  );

  assert.equal(scope.project, null);
  assert.equal(scope.missingProject, true);
  assert.deepEqual(scope.hosts, []);
  assert.deepEqual(scope.workspaces, []);

  const gate = projectLaunchGate(scope, "");
  assert.equal(gate.blocked, true);
  assert.match(gate.message ?? "", /no longer available/);
});

test("project launches require an explicit workspace when several exist", () => {
  const scope = newSessionScope(
    [project],
    project.id,
    [host("host-a"), host("host-b")],
    [
      workspace("workspace-a", "project-app", "host-a", "C:\\work\\app"),
      workspace("workspace-b", "project-app", "host-b", "/srv/app"),
    ],
  );

  const missing = projectLaunchGate(scope, "");
  assert.equal(missing.blocked, true);
  assert.match(missing.message ?? "", /Choose a workspace/);

  assert.equal(projectLaunchGate(scope, "workspace-a").blocked, false);
  assert.equal(projectLaunchGate(scope, "workspace-b").blocked, false);

  const wrongHost = projectLaunchGate(scope, "workspace-a", "host-b");
  assert.equal(wrongHost.blocked, true);
  assert.match(wrongHost.message ?? "", /not registered on this Host/);

  const foreign = projectLaunchGate(scope, "workspace-other");
  assert.equal(foreign.blocked, true);
  assert.match(foreign.message ?? "", /not part of this project/);
});

test("a project without workspaces cannot launch a task", () => {
  const emptyProject: LogicalProject = {
    id: "project-empty",
    name: "Empty",
    workspaces: [],
  };
  const scope = newSessionScope([emptyProject], emptyProject.id, [host("host-a")], []);

  assert.equal(scope.missingProject, false);
  assert.deepEqual(scope.hosts, []);

  const gate = projectLaunchGate(scope, "");
  assert.equal(gate.blocked, true);
  assert.match(gate.message ?? "", /no workspaces/);
});

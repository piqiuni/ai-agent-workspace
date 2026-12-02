import assert from "node:assert/strict";
import test from "node:test";
import {
  countUnimportedSessions,
  groupImportedProjects,
  groupProjectSessions,
} from "../src/lib/projectGroups.js";

const host = (id: string) => ({
  id,
  name: id,
  kind: "local" as const,
  status: "online" as const,
  lastSeenAt: null,
  error: null,
  serverVersion: null,
});

const session = (id: string, cwd: string, updatedAt: number, nativeProjectId: string | null = null) => ({
  id,
  title: id,
  cwd,
  nativeProjectId,
  projectId: nativeProjectId,
  source: null,
  updatedAt,
  createdAt: updatedAt,
  status: "idle" as const,
  model: null,
  reasoningEffort: null,
  preview: null,
  liveOwner: null,
  ownership: "unknown" as const,
});

test("Projects mode keeps imported cross-host groups and zero-session projects", () => {
  const hostA = host("host-a");
  const hostB = host("host-b");
  const projects = [
    {
      id: "project-shared",
      name: "Shared project",
      workspaces: [
        {
          id: "ws-a",
          projectId: "project-shared",
          hostId: hostA.id,
          cwd: "/work/shared",
          branch: null,
          kind: "checkout" as const,
          parentWorkspaceId: null,
        },
        {
          id: "ws-b",
          projectId: "project-shared",
          hostId: hostB.id,
          cwd: "/work/shared",
          branch: null,
          kind: "checkout" as const,
          parentWorkspaceId: null,
        },
      ],
    },
    {
      id: "project-empty",
      name: "Empty project",
      workspaces: [
        {
          id: "ws-empty",
          projectId: "project-empty",
          hostId: hostA.id,
          cwd: "/work/empty",
          branch: null,
          kind: "checkout" as const,
          parentWorkspaceId: null,
        },
      ],
    },
  ];
  const sessions = new Map([
    [hostA.id, [session("a", "/work/shared/api", 20), session("outside", "/work/outsider", 10)]],
    [hostB.id, [session("b", "/work/shared/web", 30)]],
  ]);

  const groups = groupImportedProjects([hostA, hostB], sessions, projects);
  assert.equal(groups.length, 2);
  const shared = groups.find((group) => group.logicalProjectId === "project-shared");
  assert.deepEqual(
    shared?.sessions.map((entry) => [entry.host.id, entry.session.id]),
    [["host-b", "b"], ["host-a", "a"]],
  );
  assert.deepEqual(shared?.hosts.map((entry) => entry.id), ["host-a", "host-b"]);
  const empty = groups.find((group) => group.logicalProjectId === "project-empty");
  assert.equal(empty?.sessions.length, 0);
  assert.equal(empty?.name, "Empty project");

  const globalGroups = groupProjectSessions([hostA, hostB], sessions, new Map(), projects);
  assert.ok(globalGroups.some((group) => group.sessions.some((entry) => entry.session.id === "outside")));
  assert.equal(
    countUnimportedSessions([hostA, hostB], sessions, new Map(), projects),
    1,
  );
});

test("Projects mode search stays inside imported projects", () => {
  const hostA = host("host-a");
  const projects = [
    {
      id: "project-imported",
      name: "Imported",
      workspaces: [
        {
          id: "ws",
          projectId: "project-imported",
          hostId: hostA.id,
          cwd: "/work/imported",
          branch: null,
          kind: "checkout" as const,
          parentWorkspaceId: null,
        },
      ],
    },
  ];
  const sessions = new Map([
    [hostA.id, [session("inside", "/work/imported/task", 1), session("outside", "/work/missing", 2)]],
  ]);
  const groups = groupImportedProjects([hostA], sessions, projects);
  assert.deepEqual(
    groups.flatMap((group) => group.sessions.map((entry) => entry.session.id)),
    ["inside"],
  );
});

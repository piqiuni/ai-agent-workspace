import assert from "node:assert/strict";
import test from "node:test";
import type { Host, LogicalProject, SessionStatus, SessionSummary } from "../src/lib/api.js";
import {
  countUnimportedSessions,
  groupHostWorkspaces,
  groupImportedProjects,
  groupProjectSessions,
  searchGlobalSessions,
  sessionsForWorkspace,
} from "../src/lib/projectGroups.js";
import { workspaceKeyFor } from "../src/lib/workspaceTabs.js";

const host = (id: string, name = id): Host => ({
  id,
  name,
  kind: "local",
  status: "online",
  lastSeenAt: null,
  error: null,
  serverVersion: null,
});

const session = (
  id: string,
  cwd: string | null,
  updatedAt: number,
  status: SessionStatus = "idle",
  nativeProjectId: string | null = null,
): SessionSummary => ({
  id,
  title: id,
  cwd,
  nativeProjectId,
  projectId: nativeProjectId,
  source: null,
  updatedAt,
  createdAt: updatedAt,
  status,
  model: null,
  reasoningEffort: null,
  preview: null,
  liveOwner: null,
  ownership: "unknown",
});

test("Paseo Host -> Workspace tree groups managed checkouts, worktrees, and unmanaged dirs with aggregated badges", () => {
  const hostA = host("host-a", "Local Workstation");
  const hostB = host("host-b", "GPU Server");
  const projects: LogicalProject[] = [
    {
      id: "project-repo",
      name: "Sovrel",
      workspaces: [
        {
          id: "ws-main",
          projectId: "project-repo",
          hostId: hostA.id,
          cwd: "/work/sovrel",
          branch: "main",
          kind: "checkout",
          parentWorkspaceId: null,
        },
        {
          id: "ws-wt",
          projectId: "project-repo",
          hostId: hostA.id,
          cwd: "/work/sovrel-wt-41",
          branch: "feat/issue-41",
          kind: "worktree",
          parentWorkspaceId: "ws-main",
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
          hostId: hostB.id,
          cwd: "/srv/empty",
          branch: null,
          kind: "checkout",
          parentWorkspaceId: null,
        },
      ],
    },
  ];
  const sessions = new Map<string, SessionSummary[]>([
    [
      hostA.id,
      [
        session("s-run", "/work/sovrel/web", 40, "running"),
        session("s-wait", "/work/sovrel", 35, "waiting"),
        session("s-wt", "/work/sovrel-wt-41", 50, "idle"),
        session("s-unmanaged", "/work/scratch", 20, "running"),
      ],
    ],
    [hostB.id, [session("s-b-unmanaged", "/srv/labs", 10, "idle")]],
  ]);

  const unread = new Set<string>([`${hostA.id}:s-wt`, `${hostA.id}:s-unmanaged`]);
  const approvalCounts = new Map<string, number>([[`${hostA.id}:s-run`, 2]]);

  const tree = groupHostWorkspaces(
    [hostA, hostB],
    sessions,
    new Map(),
    projects,
    { unread, approvalCounts },
  );

  assert.equal(tree.length, 2);
  const nodeA = tree[0];
  assert.equal(nodeA.host.id, hostA.id);
  assert.equal(nodeA.workspaces.length, 2, "checkout and worktree stay separate Level-2 nodes");
  assert.equal(nodeA.unmanaged.length, 1, "unmanaged directory goes to collapsed fallback group");

  const wtNode = nodeA.workspaces.find((ws) => ws.workspaceId === "ws-wt");
  assert.ok(wtNode);
  assert.equal(wtNode.kind, "worktree");
  assert.equal(wtNode.branch, "feat/issue-41");
  assert.equal(wtNode.status.unreadCount, 1);
  assert.equal(wtNode.status.runningCount, 0);

  const mainNode = nodeA.workspaces.find((ws) => ws.workspaceId === "ws-main");
  assert.ok(mainNode);
  assert.equal(mainNode.status.runningCount, 1);
  assert.equal(
    mainNode.status.approvalCount,
    3,
    "aggregates explicit approval events (2) plus waiting sessions (1)",
  );
  assert.equal(mainNode.status.sessionCount, 2);

  const unmanagedDir = nodeA.unmanaged[0];
  assert.equal(unmanagedDir.managed, false);
  assert.equal(unmanagedDir.cwd, "/work/scratch");
  assert.equal(unmanagedDir.status.runningCount, 1);
  assert.equal(unmanagedDir.status.unreadCount, 1);

  const nodeB = tree[1];
  assert.equal(nodeB.workspaces.length, 1);
  assert.equal(nodeB.workspaces[0].name, "Empty project");
  assert.equal(nodeB.workspaces[0].status.sessionCount, 0);
  assert.equal(nodeB.unmanaged.length, 1);
  assert.equal(nodeB.unmanaged[0].name, "labs");

  // Workspace-scoped session lookup and global Ctrl+K search
  const mainKey = workspaceKeyFor(hostA.id, "/work/sovrel");
  const mainSessions = sessionsForWorkspace(
    mainKey,
    sessions,
    projects.flatMap((project) => project.workspaces),
  );
  assert.deepEqual(
    mainSessions.map((entry) => entry.id),
    ["s-run", "s-wait"],
  );

  const globalHits = searchGlobalSessions(
    [hostA, hostB],
    sessions,
    "unmanaged",
    [],
    new Map(),
    projects,
  );
  assert.deepEqual(
    globalHits.map((hit) => hit.session.id),
    ["s-unmanaged", "s-b-unmanaged"],
  );
});

test("Legacy grouping helpers remain compatible for existing callers", () => {
  const hostA = host("host-a");
  const hostB = host("host-b");
  const projects: LogicalProject[] = [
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
          kind: "checkout",
          parentWorkspaceId: null,
        },
        {
          id: "ws-b",
          projectId: "project-shared",
          hostId: hostB.id,
          cwd: "/work/shared",
          branch: null,
          kind: "checkout",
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
  assert.equal(groups.length, 1);
  assert.equal(
    countUnimportedSessions([hostA, hostB], sessions, new Map(), projects),
    1,
  );
  const globalGroups = groupProjectSessions([hostA, hostB], sessions, new Map(), projects);
  assert.ok(globalGroups.some((group) => group.sessions.some((entry) => entry.session.id === "outside")));
});

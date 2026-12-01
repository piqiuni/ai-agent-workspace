import assert from "node:assert/strict";
import test from "node:test";
import { groupProjectSessions } from "../../web/src/lib/projectGroups.js";

const host = (id: string, name = id) => ({
  id,
  name,
  kind: "local" as const,
  status: "online" as const,
  lastSeenAt: null,
  error: null,
  serverVersion: null,
});

const session = (id: string, cwd: string | null, updatedAt: number, projectId: string | null = null) => ({
  id,
  title: id,
  cwd,
  projectId,
  nativeProjectId: projectId,
  source: null,
  updatedAt,
  createdAt: null,
  status: "idle" as const,
  model: null,
  reasoningEffort: null,
  preview: null,
  liveOwner: null,
  ownership: "unknown" as const,
});

test("project groups preserve host scope and order conversations by activity", () => {
  const groups = groupProjectSessions(
    [host("host-a", "Build machine"), host("host-b", "Test machine")],
    new Map([
      ["host-a", [session("old", "C:\\work\\app", 10, "native-app"), session("new", "C:\\work\\app", 20, "native-app")]],
      ["host-b", [session("remote", "/srv/app", 30, "native-app")]],
    ]),
    new Map([
      ["host-a", [{ id: "native-app", name: "Workspace", roots: ["C:\\work\\app"] }]],
      ["host-b", [{ id: "native-app", name: "Workspace", roots: ["/srv/app"] }]],
    ]),
  );

  assert.equal(groups.length, 2);
  assert.equal(groups[0]?.hosts[0]?.id, "host-b");
  assert.equal(groups[0]?.name, "Workspace");
  assert.equal(groups[0]?.logicalProjectId, null);
  assert.deepEqual(groups[1]?.sessions.map((entry) => entry.session.id), ["new", "old"]);
  assert.notEqual(groups[0]?.key, groups[1]?.key);
});

test("project root matching respects directory boundaries and prefers the longest root", () => {
  const groups = groupProjectSessions(
    [host("host-a")],
    new Map([
      ["host-a", [
        session("inside-nested", "C:\\work\\app\\packages\\web", 30),
        session("prefix-neighbor", "C:\\work\\application", 20),
      ]],
    ]),
    new Map([
      ["host-a", [
        { id: "app", name: "App", roots: ["C:\\work\\app"] },
        { id: "web", name: "Web", roots: ["C:\\work\\app\\packages\\web"] },
      ]],
    ]),
  );

  assert.equal(groups.length, 2);
  assert.equal(
    groups.find((group) => group.sessions[0]?.session.id === "inside-nested")?.name,
    "Web",
  );
  assert.equal(
    groups.find((group) => group.sessions[0]?.session.id === "prefix-neighbor")?.name,
    "application",
  );
});

test("explicit logical workspaces group conversations across hosts", () => {
  const groups = groupProjectSessions(
    [host("host-a", "Build machine"), host("host-b", "Test machine")],
    new Map([
      ["host-a", [session("duplicate-native-id", "C:\\work\\app\\packages\\api", 10)]],
      ["host-b", [session("duplicate-native-id", "/srv/app/web", 20)]],
    ]),
    new Map(),
    [{
      id: "logical-app",
      name: "Shared app",
      workspaces: [
        {
          id: "workspace-a",
          projectId: "logical-app",
          hostId: "host-a",
          cwd: "C:\\work\\app",
          branch: "main",
          kind: "checkout",
          parentWorkspaceId: null,
        },
        {
          id: "workspace-b",
          projectId: "logical-app",
          hostId: "host-b",
          cwd: "/srv/app",
          branch: "main",
          kind: "checkout",
          parentWorkspaceId: null,
        },
      ],
    }],
  );

  assert.equal(groups.length, 1);
  assert.equal(groups[0]?.name, "Shared app");
  assert.equal(groups[0]?.logicalProjectId, "logical-app");
  assert.deepEqual(groups[0]?.hosts.map((entry) => entry.id), ["host-a", "host-b"]);
  assert.deepEqual(
    groups[0]?.sessions.map((entry) => [entry.host.id, entry.session.id]),
    [
      ["host-b", "duplicate-native-id"],
      ["host-a", "duplicate-native-id"],
    ],
  );
});

test("unassigned and unknown-native-project sessions stay host-scoped and distinct", () => {
  const groups = groupProjectSessions(
    [host("host-a"), host("host-b")],
    new Map([
      ["host-a", [session("one", null, 1), session("two", null, 2, "unknown-project")]],
      ["host-b", [session("three", null, 3)]],
    ]),
    new Map(),
  );

  assert.equal(groups.length, 3);
  assert.ok(groups.every((group) => group.name === "Chats"));
  const hostAGroups = groups.filter((group) => group.hosts[0]?.id === "host-a");
  assert.equal(hostAGroups.length, 2);
  assert.notEqual(hostAGroups[0]?.key, hostAGroups[1]?.key);
});

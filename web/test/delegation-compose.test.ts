import assert from "node:assert/strict";
import test from "node:test";

import type { Host, Workspace } from "../src/lib/api";
import {
  buildDelegationCreateInput,
  delegationDefaults,
  delegationDraftError,
  unverifiedWorkspaceCount,
  verifiedWorkspacesOnHost,
  type DelegationDraft,
} from "../src/lib/delegationCompose";

const hosts: Host[] = [
  {
    id: "host-a",
    name: "Local",
    kind: "local",
    status: "online",
    enabled: true,
    lastSeenAt: null,
    error: null,
    serverVersion: null,
    providers: ["codex"],
  },
  {
    id: "host-b",
    name: "Remote",
    kind: "ssh",
    status: "online",
    enabled: true,
    lastSeenAt: null,
    error: null,
    serverVersion: null,
    providers: ["claude-code"],
  },
  {
    id: "host-off",
    name: "Disabled",
    kind: "ssh",
    status: "disabled",
    enabled: false,
    lastSeenAt: null,
    error: null,
    serverVersion: null,
    providers: ["codex"],
  },
];

const verified = (id: string, hostId: string): Workspace => ({
  id,
  projectId: null,
  hostId,
  cwd: `/srv/${id}`,
  branch: "main",
  kind: "checkout",
  parentWorkspaceId: null,
  verification: {
    id: `mapping-${id}`,
    hostId,
    workspaceId: id,
    localRoot: null,
    hostRoot: `/srv/${id}`,
    state: "verified",
    platform: "posix",
    caseSensitivity: "sensitive",
    homePath: "/home/dev",
    verifiedAt: 1,
    errorCode: null,
    error: null,
  },
});

const workspaces: Workspace[] = [
  verified("workspace-a", "host-a"),
  {
    ...verified("workspace-b", "host-a"),
    verification: { ...verified("workspace-b", "host-a").verification!, state: "failed" },
  },
  verified("workspace-c", "host-b"),
];

test("only verified Workspaces on the selected Host are selectable", () => {
  assert.deepEqual(
    verifiedWorkspacesOnHost(workspaces, "host-a").map((workspace) => workspace.id),
    ["workspace-a"],
  );
  assert.equal(unverifiedWorkspaceCount(workspaces, "host-a"), 1);
  assert.deepEqual(
    verifiedWorkspacesOnHost(workspaces, "host-b").map((workspace) => workspace.id),
    ["workspace-c"],
  );
});

test("defaults follow the current session Host and Provider", () => {
  assert.deepEqual(
    delegationDefaults({
      hosts,
      workspaces,
      sessionHostId: "host-b",
      sessionProviderId: "claude-code",
    }),
    {
      targetHostId: "host-b",
      targetWorkspaceId: "workspace-c",
      targetProviderId: "claude-code",
    },
  );
});

test("defaults skip a disabled session Host and fall back to advertised Provider", () => {
  assert.deepEqual(
    delegationDefaults({
      hosts,
      workspaces,
      sessionHostId: "host-off",
      sessionProviderId: null,
    }),
    {
      targetHostId: "host-a",
      targetWorkspaceId: "workspace-a",
      targetProviderId: "codex",
    },
  );
});

const draft: DelegationDraft = {
  sourceAgentId: "agent-1",
  targetHostId: "host-a",
  targetWorkspaceId: "workspace-a",
  targetProviderId: "codex",
  taskPrompt: "  Inspect the failing test  ",
  permission: "readonly",
  acceptanceProfiles: ["lint"],
};

test("draft validation reports the first missing or unsafe field", () => {
  assert.equal(delegationDraftError({ ...draft, sourceAgentId: "" }), "Choose a source Agent.");
  assert.equal(
    delegationDraftError({ ...draft, targetWorkspaceId: "" }),
    "Choose a verified target Workspace.",
  );
  assert.equal(delegationDraftError({ ...draft, taskPrompt: "   " }), "Describe the task.");
  assert.equal(
    delegationDraftError({ ...draft, acceptanceProfiles: ["lint", "lint"] }),
    "Acceptance profiles must not repeat.",
  );
  assert.equal(
    delegationDraftError({ ...draft, acceptanceProfiles: ["unknown"] }),
    "Choose only registered acceptance profiles.",
  );
  assert.equal(delegationDraftError(draft), "");
});

test("create input trims task text and keeps the explicit boundaries", () => {
  const input = buildDelegationCreateInput(draft);
  assert.equal(input.taskPrompt, "Inspect the failing test");
  assert.deepEqual(input.target, {
    providerId: "codex",
    hostId: "host-a",
    workspaceId: "workspace-a",
  });
  assert.equal(input.permission, "readonly");
  assert.deepEqual(input.acceptanceProfiles, ["lint"]);
  assert.throws(
    () => buildDelegationCreateInput({ ...draft, taskPrompt: "" }),
    /Describe the task/,
  );
});

import assert from "node:assert/strict";
import test from "node:test";

import type { AgentInfo, Host, Workspace } from "../src/lib/api";
import {
  advertisedProvidersForHost,
  buildDelegationCreateInput,
  delegationDefaults,
  delegationDraftError,
  hostSupportsProvider,
  initialSourceAgentId,
  nextTabStopIndex,
  unverifiedWorkspaceCount,
  verifiedWorkspacesOnHost,
  type DelegationDraft,
} from "../src/lib/delegationCompose";
import { translate } from "../src/i18n/store";
import type { Translator } from "../src/i18n/store";
import type { Locale } from "../src/i18n/types";

const tFor = (locale: Locale): Translator["t"] =>
  (key, vars) => translate(locale, key, vars);
const tEn = tFor("en-US");
const tZh = tFor("zh-CN");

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

test("Provider choices follow each Host's advertisement and adapter rules", () => {
  assert.deepEqual(advertisedProvidersForHost(hosts[0]), ["codex"]);
  assert.deepEqual(advertisedProvidersForHost(hosts[1]), ["claude-code"]);
  assert.deepEqual(advertisedProvidersForHost(hosts[2]), []);
  assert.equal(hostSupportsProvider(hosts[1], "codex"), false);
  assert.equal(hostSupportsProvider(hosts[2], "codex"), false);

  const sshDefault: Host = { ...hosts[1], providers: undefined };
  assert.deepEqual(advertisedProvidersForHost(sshDefault), ["codex", "claude-code"]);
  assert.deepEqual(
    advertisedProvidersForHost({ ...sshDefault, kind: "ws" }),
    ["codex"],
  );
  assert.deepEqual(
    advertisedProvidersForHost({ ...sshDefault, kind: "agent" }),
    ["codex", "agy"],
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

test("defaults drop a session Provider the Host does not advertise", () => {
  assert.deepEqual(
    delegationDefaults({
      hosts,
      workspaces,
      sessionHostId: "host-b",
      sessionProviderId: "codex",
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

test("draft validation rejects a Provider the target Host does not advertise", () => {
  assert.equal(
    delegationDraftError({ ...draft, targetProviderId: "claude-code" }, hosts),
    "The target Host does not advertise this Provider.",
  );
  assert.equal(
    delegationDraftError({ ...draft, targetProviderId: "" }, hosts),
    "Choose a Provider the target Host advertises.",
  );
  assert.equal(delegationDraftError(draft, hosts), "");
});

test("a source Agent is only preselected when the session resolved it", () => {
  const agents: AgentInfo[] = [
    {
      id: "agent-1",
      name: "Planner",
      online: true,
      createdAt: 1,
      lastSeenAt: 2,
      hosts: 1,
    },
    {
      id: "agent-2",
      name: "Reviewer",
      online: false,
      createdAt: 1,
      lastSeenAt: null,
      hosts: 0,
    },
  ];
  assert.equal(initialSourceAgentId(agents, null), "");
  assert.equal(initialSourceAgentId(agents, "agent-1"), "agent-1");
  assert.equal(initialSourceAgentId(agents, "agent-unknown"), "");
});

test("Tab stops wrap inside the dialog", () => {
  assert.equal(nextTabStopIndex(2, 3, false), 0);
  assert.equal(nextTabStopIndex(0, 3, true), 2);
  assert.equal(nextTabStopIndex(1, 3, false), 2);
  assert.equal(nextTabStopIndex(-1, 3, false), 0);
  assert.equal(nextTabStopIndex(-1, 3, true), 2);
  assert.equal(nextTabStopIndex(0, 0, false), -1);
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
  assert.throws(
    () => buildDelegationCreateInput({ ...draft, targetProviderId: "" }),
    /Choose a Provider/,
  );
});

test("draft blockers and create errors localize in both catalogs", () => {
  assert.equal(
    delegationDraftError({ ...draft, sourceAgentId: "" }, undefined, tZh),
    "请选择来源 Agent。",
  );
  assert.equal(
    delegationDraftError({ ...draft, targetWorkspaceId: "" }, undefined, tZh),
    "请选择已验证的目标工作区。",
  );
  assert.equal(
    delegationDraftError({ ...draft, targetProviderId: "claude-code" }, hosts, tZh),
    "目标 Host 未声明支持此 Provider。",
  );
  assert.equal(
    delegationDraftError({ ...draft, acceptanceProfiles: ["lint", "lint"] }, undefined, tZh),
    "验收配置不能重复。",
  );
  assert.equal(
    delegationDraftError({ ...draft, targetHostId: "" }, undefined, tEn),
    "Choose a target Host.",
  );
  assert.equal(delegationDraftError(draft, hosts, tEn), "");
  assert.equal(delegationDraftError(draft, hosts, tZh), "");
  assert.throws(
    () => buildDelegationCreateInput({ ...draft, taskPrompt: "" }, tZh),
    /请描述任务/,
  );
});

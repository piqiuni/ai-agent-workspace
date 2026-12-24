import assert from "node:assert/strict";
import test from "node:test";
import type { HostRow, WorkspaceRow } from "../src/db.js";
import { WorkspaceScopeError } from "../src/hostPathScope.js";
import type { ProviderProbe } from "../src/contracts.js";
import { ComposeAuthorizer } from "../src/mobile/compose/authorization.js";
import {
  buildComposeTargets,
  composeTargetsEnvelopeBytes,
  hasLoneSurrogate,
  sanitizeComposeLabel,
  sanitizeWorkspaceDisplayLabel,
} from "../src/mobile/compose/targetsModel.js";
import { MOBILE_COMPOSE_MAX_CONTROL_BYTES } from "../src/mobile/compose/types.js";
import { MobileProtocolError } from "../src/mobile/protocol/errors.js";
import type { MobileAuthContext } from "../src/mobile/protocol/types.js";
import type { ModelChatService } from "../src/modelGateway/chat/service.js";

const GATEWAY_ID = "gw:v1:compose-targets";
const NOW = 1_766_560_000_000;

function makeHost(overrides: Partial<HostRow> & { id: string; userId: string }): HostRow {
  return {
    createdAt: NOW,
    updatedAt: NOW,
    config: {
      name: "Studio PC",
      kind: "local",
      enabled: true,
    },
    ...overrides,
  };
}

function makeWorkspace(
  overrides: Partial<WorkspaceRow> & { id: string; userId: string; hostId: string; cwd: string },
): WorkspaceRow {
  return {
    projectId: null,
    branch: "refs/heads/main",
    kind: "checkout",
    parentWorkspaceId: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function fullReadAuth(userId: string, overrides: Partial<MobileAuthContext> = {}): MobileAuthContext {
  return {
    userId,
    deviceId: "dev:v1:11111111-1111-4111-8111-111111111111",
    gatewayId: GATEWAY_ID,
    grantRevision: "1",
    grants: ["sessions.read", "hosts.read", "projects.read", "models.read"],
    grantScopes: [
      {
        capability: "sessions.read",
        resource: { kind: "gateway", id: GATEWAY_ID },
        constraints: { readOnly: true },
      },
      {
        capability: "hosts.read",
        resource: { kind: "gateway", id: GATEWAY_ID },
        constraints: { readOnly: true },
      },
      {
        capability: "projects.read",
        resource: { kind: "gateway", id: GATEWAY_ID },
        constraints: { readOnly: true },
      },
      {
        capability: "models.read",
        resource: { kind: "gateway", id: GATEWAY_ID },
        constraints: { readOnly: true },
      },
    ],
    ...overrides,
  };
}

function availableProbe(provider: "codex" | "claude-code" | "agy"): ProviderProbe {
  return {
    provider,
    availability: "available",
    version: "1.0.0",
    error: null,
    checkedAt: NOW,
  };
}

test("compose.targets isolates users and filters hosts, workspaces, and assistants by grant scope", () => {
  const hostA = makeHost({
    id: "host-a",
    userId: "user-a",
    config: { name: "Alpha root@10.0.0.1 C:\\Users\\Alice", kind: "local", enabled: true },
  });
  const hostA2 = makeHost({
    id: "host-a2",
    userId: "user-a",
    config: { name: "Disabled", kind: "local", enabled: false },
  });
  const hostB = makeHost({
    id: "host-b",
    userId: "user-b",
    config: { name: "Beta", kind: "local", enabled: true },
  });
  const wsA = makeWorkspace({
    id: "ws-a",
    userId: "user-a",
    hostId: "host-a",
    cwd: "C:\\Users\\Alice\\Secret\\alpha-repo",
  });
  const wsB = makeWorkspace({
    id: "ws-b",
    userId: "user-b",
    hostId: "host-b",
    cwd: "/home/bob/beta-repo",
  });
  const fakeModelService = {
    listPublicProjection(userId: string) {
      if (userId !== "user-a") return { endpoints: [], assistants: [] };
      return {
        endpoints: [
          {
            id: "ep-1",
            displayName: "OpenAI",
            protocol: "openai-compatible-chat",
            available: true,
            models: [
              { modelId: "gpt-4.1", capabilities: { toolCalling: "supported", streaming: "supported", imageInput: "unknown" } },
            ],
          },
          {
            id: "ep-2",
            displayName: "Private",
            protocol: "openai-compatible-chat",
            available: true,
            models: [
              { modelId: "other-model", capabilities: { toolCalling: "unsupported", streaming: "supported", imageInput: "unknown" } },
            ],
          },
        ],
        assistants: [
          { id: "asst-1", displayName: "Tool Asst", defaultModelId: "gpt-4.1", available: true },
          { id: "asst-2", displayName: "Hidden Asst", defaultModelId: "other-model", available: true },
        ],
      };
    },
    listAssistants(userId: string) {
      if (userId !== "user-a") return [];
      return [
        {
          id: "asst-1",
          displayName: "Tool Asst sk-secret123456\u202e",
          defaultEndpointId: "ep-1",
          defaultModelId: "gpt-4.1",
          systemPrompt: "",
          temperature: null,
          maxOutputTokens: null,
          revision: 1,
          createdAt: NOW,
          updatedAt: NOW,
        },
        {
          id: "asst-2",
          displayName: "Hidden Asst",
          defaultEndpointId: "ep-2",
          defaultModelId: "other-model",
          systemPrompt: "",
          temperature: null,
          maxOutputTokens: null,
          revision: 1,
          createdAt: NOW,
          updatedAt: NOW,
        },
      ];
    },
  } as unknown as ModelChatService;

  const authorizer = new ComposeAuthorizer({ now: () => NOW });
  const deps = {
    listHosts: (uid: string) => [hostA, hostA2, hostB].filter((h) => h.userId === uid),
    listWorkspaces: (uid: string) => [wsA, wsB].filter((w) => w.userId === uid),
    listProjects: () => [],
    getUserClaudeResumeMode: () => "turn-resume" as const,
    verifyWorkspaceScope: (_uid: string, host: HostRow, wsId: string) => ({
      workspaceId: wsId,
      hostId: host.id,
      root: "/verified",
      semantics: { platform: "posix" as const, caseSensitivity: "sensitive" as const },
      mapping: {} as never,
    }),
    getLatestProbe: (_uid: string, _hid: string, provider: "codex" | "claude-code" | "agy") =>
      availableProbe(provider),
    getHostStatus: () => "online" as const,
    getImageInputSupported: () => true,
    getModelChatService: () => fakeModelService,
    now: () => NOW,
  };

  // Full grants for user-a: sees sanitized hostA, wsA, both assistants; never hostA2 or user-b.
  const full = buildComposeTargets(fullReadAuth("user-a"), authorizer, deps, new AbortController().signal);
  assert.equal(full.hosts.length, 1);
  assert.equal(full.hosts[0]?.id, "host-a");
  assert.equal(full.hosts[0]?.label, "Alpha");
  assert.equal(full.workspaces.length, 1);
  assert.equal(full.workspaces[0]?.label, "alpha-repo");
  assert.equal(full.workspaces[0]?.creatable, true);
  assert.equal(JSON.stringify(full).includes("Alice"), false);
  assert.equal(JSON.stringify(full).includes("10.0.0.1"), false);
  assert.equal(JSON.stringify(full).includes("sk-secret123456"), false);
  assert.equal(JSON.stringify(full).includes("\u202e"), false);
  assert.equal(full.assistants.length, 2);
  assert.equal(full.assistants[0]?.capability, "tool-capable");
  assert.equal(full.assistants[1]?.capability, "chat-only");

  // Narrow grants: sessions.read only => hosts, workspaces, assistants omitted fail-closed.
  const sessionsOnly = buildComposeTargets(
    fullReadAuth("user-a", {
      grants: ["sessions.read"],
      grantScopes: [
        {
          capability: "sessions.read",
          resource: { kind: "gateway", id: GATEWAY_ID },
          constraints: { readOnly: true },
        },
      ],
    }),
    authorizer,
    deps,
    new AbortController().signal,
  );
  assert.deepEqual(sessionsOnly.hosts, []);
  assert.deepEqual(sessionsOnly.workspaces, []);
  assert.deepEqual(sessionsOnly.assistants, []);

  // Model-scoped models.read sees only asst-1.
  const modelScoped = buildComposeTargets(
    fullReadAuth("user-a", {
      grantScopes: [
        { capability: "sessions.read", resource: { kind: "gateway", id: GATEWAY_ID }, constraints: { readOnly: true } },
        { capability: "hosts.read", resource: { kind: "host", id: "host-a" }, constraints: { readOnly: true } },
        { capability: "projects.read", resource: { kind: "workspace", id: "ws-a" }, constraints: { readOnly: true } },
        { capability: "models.read", resource: { kind: "model", id: "ep-1::gpt-4.1" }, constraints: { readOnly: true } },
      ],
    }),
    authorizer,
    deps,
    new AbortController().signal,
  );
  assert.deepEqual(modelScoped.assistants.map((a) => a.id), ["asst-1"]);

  // Expired sessions.read grant fails closed with forbidden.
  assert.throws(
    () =>
      buildComposeTargets(
        fullReadAuth("user-a", {
          grantScopes: [
            {
              capability: "sessions.read",
              resource: { kind: "gateway", id: GATEWAY_ID },
              constraints: { readOnly: true, expiresAt: NOW - 1 },
            },
          ],
        }),
        authorizer,
        deps,
        new AbortController().signal,
      ),
    (error: unknown) => error instanceof MobileProtocolError && error.code === "forbidden",
  );
});

test("compose.targets marks unverified, offline, missing, and conflict workspaces non-creatable and reports provider support", () => {
  const localHost = makeHost({
    id: "local-1",
    userId: "u1",
    config: { name: "Local", kind: "local", enabled: true },
  });
  const sshHost = makeHost({
    id: "ssh-1",
    userId: "u1",
    config: { name: "Remote", kind: "ssh", enabled: true, providers: ["codex"] },
  });
  const agentHost = makeHost({
    id: "agent-1",
    userId: "u1",
    config: { name: "Agent", kind: "agent", enabled: true, providers: ["agy"] },
  });
  const workspaces = [
    makeWorkspace({ id: "ws-ok", userId: "u1", hostId: "local-1", cwd: "/srv/ok" }),
    makeWorkspace({ id: "ws-unv", userId: "u1", hostId: "local-1", cwd: "/srv/unv" }),
    makeWorkspace({ id: "ws-off", userId: "u1", hostId: "ssh-1", cwd: "/srv/off" }),
    makeWorkspace({ id: "ws-cnf", userId: "u1", hostId: "ssh-1", cwd: "/srv/cnf" }),
    makeWorkspace({ id: "ws-mis", userId: "u1", hostId: "agent-1", cwd: "/srv/mis" }),
  ];

  const result = buildComposeTargets(
    fullReadAuth("u1"),
    new ComposeAuthorizer({ now: () => NOW }),
    {
      listHosts: () => [localHost, sshHost, agentHost],
      listWorkspaces: () => workspaces,
      listProjects: () => [],
      getUserClaudeResumeMode: () => "pty-only",
      verifyWorkspaceScope: (_u, host, wsId) => {
        if (wsId === "ws-unv") throw new WorkspaceScopeError("path_unverified", "unverified");
        if (wsId === "ws-off") throw new WorkspaceScopeError("host_offline", "offline");
        if (wsId === "ws-cnf") throw new WorkspaceScopeError("path_outside_scope", "conflict");
        if (wsId === "ws-mis") throw new WorkspaceScopeError("not_found", "missing");
        return {
          workspaceId: wsId,
          hostId: host.id,
          root: "/srv/ok",
          semantics: { platform: "posix", caseSensitivity: "sensitive" },
          mapping: {} as never,
        };
      },
      getLatestProbe: (_u, hid, provider) => {
        if (hid === "local-1" && provider === "codex") return availableProbe("codex");
        if (hid === "ssh-1" && provider === "codex") return { provider, availability: "unknown", version: null, error: null, checkedAt: NOW };
        return null;
      },
      getHostStatus: (_u, host) => (host.id === "local-1" ? "online" : "offline"),
      hostSupportsAcp: () => false,
      hostSupportsAgy: (host) => host.id === "agent-1",
      getImageInputSupported: () => false,
      now: () => NOW,
    },
    new AbortController().signal,
  );

  const byWs = new Map(result.workspaces.map((ws) => [ws.id, ws]));
  assert.equal(byWs.get("ws-ok")?.creatable, true);
  assert.equal(byWs.get("ws-unv")?.creatable, false);
  assert.equal(byWs.get("ws-unv")?.reason, "workspace_unverified");
  assert.equal(byWs.get("ws-off")?.creatable, false);
  assert.equal(byWs.get("ws-off")?.reason, "host_offline");
  assert.equal(byWs.get("ws-cnf")?.creatable, false);
  assert.equal(byWs.get("ws-cnf")?.reason, "mapping_conflict");
  assert.equal(byWs.get("ws-mis")?.creatable, false);
  assert.equal(byWs.get("ws-mis")?.reason, "missing_path");

  const byHost = new Map(result.hosts.map((host) => [host.id, host]));
  const localCodex = byHost.get("local-1")?.providers.find((p) => p.id === "codex");
  const localClaude = byHost.get("local-1")?.providers.find((p) => p.id === "claude");
  const localAgy = byHost.get("local-1")?.providers.find((p) => p.id === "agy");
  assert.equal(localCodex?.createSupport, "supported");
  assert.equal(localClaude?.createSupport, "unsupported");
  assert.equal(localAgy?.createSupport, "unsupported");

  const sshCodex = byHost.get("ssh-1")?.providers.find((p) => p.id === "codex");
  assert.equal(sshCodex?.createSupport, "unknown");
  const agentCodex = byHost.get("agent-1")?.providers.find((p) => p.id === "codex");
  const agentClaude = byHost.get("agent-1")?.providers.find((p) => p.id === "claude");
  const agentAgy = byHost.get("agent-1")?.providers.find((p) => p.id === "agy");
  assert.equal(agentCodex?.createSupport, "unsupported");
  assert.equal(agentClaude?.createSupport, "unsupported");
  assert.equal(agentAgy?.createSupport, "unknown");
});

test("compose label sanitization strips secrets/paths/surrogates and budget trims oversized responses", () => {
  assert.equal(hasLoneSurrogate("hello\ud800world"), true);
  assert.equal(hasLoneSurrogate("hello😀world"), false);
  assert.equal(sanitizeComposeLabel("https://secret.example/x user@192.168.1.9 \u202eok", 80, "Host"), "ok");
  assert.equal(sanitizeComposeLabel("AIzaSyFakeKey1234567890 gsk_fakekey1234567890 xai-fakekey1234567890 AKIA1234567890ABCDEF", 80, "Host"), "Host");
  assert.equal(sanitizeComposeLabel("fe80::1 ::1 Studio", 80, "Host"), "Studio");
  assert.equal(
    sanitizeComposeLabel("2001:0db8:85a3:0000:0000:8a2e:0370:7334 Studio", 80, "Host"),
    "Studio",
  );
  assert.equal(
    sanitizeComposeLabel("2001:db8::1 2001:db8:: Studio", 80, "Host"),
    "Studio",
  );
  assert.equal(sanitizeComposeLabel("ab:cd:ef Studio", 80, "Host"), "ab:cd:ef Studio");
  assert.equal(sanitizeComposeLabel("ab:cd:ef", 80, "Host"), "ab:cd:ef");
  assert.equal(sanitizeComposeLabel("A".repeat(2_000), 80, "Host").length, 80);
  assert.equal(sanitizeComposeLabel("C:\\Users\\Alice\\keys", 80, "Host"), "Host");
  assert.equal(
    sanitizeWorkspaceDisplayLabel(
      makeWorkspace({ id: "w1", userId: "u1", hostId: "h1", cwd: "C:\\Users\\Alice\\my-app" }),
      "/etc/shadow",
    ),
    "my-app",
  );

  // Unsorted hosts > 100 must sort before slicing so deterministic lowest IDs win.
  const unsortedHosts = Array.from({ length: 120 }, (_, index) =>
    makeHost({
      id: `host-${String(119 - index).padStart(3, "0")}`,
      userId: "u1",
      config: { name: `H${119 - index}`, kind: "local", enabled: true },
    }),
  );
  const sortedSlice = buildComposeTargets(
    fullReadAuth("u1"),
    new ComposeAuthorizer({ now: () => NOW }),
    {
      listHosts: () => unsortedHosts,
      listWorkspaces: () => [],
      listProjects: () => [],
      getLatestProbe: () => null,
      getHostStatus: () => "online",
      getImageInputSupported: () => false,
      now: () => NOW,
    },
    new AbortController().signal,
  );
  assert.equal(sortedSlice.truncated, true);
  assert.equal(sortedSlice.hosts[0]?.id, "host-000");
  assert.equal(sortedSlice.hosts.at(-1)?.id, "host-099");

  const hosts = Array.from({ length: 80 }, (_, index) =>
    makeHost({
      id: `host-${String(index).padStart(3, "0")}`,
      userId: "u1",
      config: { name: `Workstation ${index} ${"A".repeat(40)}`, kind: "local", enabled: true },
    }),
  );
  const workspaces = Array.from({ length: 280 }, (_, index) =>
    makeWorkspace({
      id: `ws-${String(index).padStart(3, "0")}`,
      userId: "u1",
      hostId: hosts[index % hosts.length]!.id,
      cwd: `/projects/repo-${index}-${"b".repeat(50)}`,
      branch: `refs/heads/feature-${"c".repeat(40)}`,
    }),
  );
  const requestId = "11111111-1111-4111-8111-111111111111";
  const result = buildComposeTargets(
    fullReadAuth("u1"),
    new ComposeAuthorizer({ now: () => NOW }),
    {
      listHosts: () => hosts,
      listWorkspaces: () => workspaces,
      listProjects: () => [],
      verifyWorkspaceScope: (_u, host, wsId) => ({
        workspaceId: wsId,
        hostId: host.id,
        root: "/ok",
        semantics: { platform: "posix", caseSensitivity: "sensitive" },
        mapping: {} as never,
      }),
      getLatestProbe: () => null,
      getHostStatus: () => "online",
      getImageInputSupported: () => false,
      now: () => NOW,
    },
    new AbortController().signal,
    requestId,
  );
  assert.equal(result.truncated, true);
  assert.ok(composeTargetsEnvelopeBytes(result, requestId) <= MOBILE_COMPOSE_MAX_CONTROL_BYTES);

  const aborted = new AbortController();
  aborted.abort();
  assert.throws(
    () =>
      buildComposeTargets(
        fullReadAuth("u1"),
        new ComposeAuthorizer({ now: () => NOW }),
        { now: () => NOW },
        aborted.signal,
      ),
    (error: unknown) => error instanceof MobileProtocolError && error.code === "deadline_exceeded",
  );
});

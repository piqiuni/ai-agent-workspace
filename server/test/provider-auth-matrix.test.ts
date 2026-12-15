import assert from "node:assert/strict";
import test from "node:test";
import {
  PROVIDER_IDS,
  type ProviderId,
  type ProviderProbe,
} from "../src/contracts.js";
import type { HostConfig, HostRow } from "../src/db.js";
import {
  PROVIDER_AUTH_MAX_CONCURRENCY,
  providerAuthMatrix,
  refreshProviderAuth,
} from "../src/providerAuthMatrix.js";

const USER_ID = "matrix-user";

function host(id: string, config: HostConfig): HostRow {
  return { id, userId: USER_ID, config, createdAt: 0, updatedAt: 0 };
}

function probe(
  provider: ProviderId,
  availability: ProviderProbe["availability"],
  loginStatus: ProviderProbe["loginStatus"] = null,
  version: string | null = null,
  options: {
    probedAt?: number;
    expiresAt?: number;
    error?: string | null;
    errorKind?: ProviderProbe["errorKind"];
  } = {},
): ProviderProbe {
  return {
    provider,
    availability,
    version,
    loginStatus,
    probedAt: options.probedAt ?? 1_000,
    expiresAt: options.expiresAt ?? 61_000,
    error: options.error ?? null,
    errorKind: options.errorKind ?? null,
  };
}

test("passive matrix maps fresh, stale and unchecked cached results without probing", () => {
  const local = host("local-1", {
    name: "Workstation",
    kind: "local",
    providers: ["codex", "claude-code"],
    enabled: true,
  });
  const ssh = host("ssh-1", {
    name: "Build box",
    kind: "ssh",
    sshTarget: "build@example.test",
    enabled: true,
  });
  const disabled = host("ssh-disabled", {
    name: "Disabled box",
    kind: "ssh",
    sshTarget: "disabled@example.test",
    enabled: false,
  });
  const ws = host("ws-1", {
    name: "Browser bridge",
    kind: "ws",
    wsUrl: "ws://127.0.0.1:1",
  });
  const lookups: string[] = [];

  const matrix = providerAuthMatrix(USER_ID, [local, ssh, disabled, ws], {
    now: 5_000,
    lastProbe: (_userId, hostId, provider) => {
      lookups.push(`${hostId}:${provider}`);
      if (hostId === "local-1" && provider === "codex") {
        return probe("codex", "available", "authenticated", "0.172.0", {
          probedAt: 1_000,
          expiresAt: 61_000,
        });
      }
      if (hostId === "local-1" && provider === "claude-code") {
        return probe("claude-code", "available", null, "2.0.1", {
          probedAt: 1_000,
          expiresAt: 4_000,
        });
      }
      return null;
    },
  });

  assert.deepEqual(matrix.groups.map((group) => group.hostId), ["local-1", "ssh-1"]);
  const localGroup = matrix.groups[0]!;
  assert.equal(localGroup.name, "Workstation");
  assert.equal(localGroup.kind, "local");
  assert.deepEqual(localGroup.providers.map((entry) => entry.provider), [
    "codex",
    "claude-code",
  ]);

  const codex = localGroup.providers[0]!;
  assert.equal(codex.availability, "available");
  assert.equal(codex.version, "0.172.0");
  assert.equal(codex.loginStatus, "authenticated");
  assert.equal(codex.cachedAt, 1_000);
  assert.equal(codex.expiresAt, 61_000);
  assert.equal(codex.stale, false);
  assert.equal(codex.errorKind, null);

  const claude = localGroup.providers[1]!;
  assert.equal(claude.availability, "available");
  assert.equal(claude.stale, true);

  const sshCodex = matrix.groups[1]!.providers.find((entry) => entry.provider === "codex")!;
  assert.equal(sshCodex.availability, null);
  assert.equal(sshCodex.cachedAt, null);
  assert.equal(sshCodex.expiresAt, null);
  assert.equal(sshCodex.stale, false);
  assert.deepEqual(matrix.groups[1]!.providers.map((entry) => entry.provider), [
    ...PROVIDER_IDS,
  ]);

  // Exactly the enabled local/SSH Provider rows are looked up; nothing for the
  // disabled Host or the WS Host, and no probe seam exists on the passive path.
  assert.deepEqual(lookups.sort(), [
    "local-1:claude-code",
    "local-1:codex",
    "ssh-1:agy",
    "ssh-1:claude-code",
    "ssh-1:codex",
  ]);
});

test("explicit refresh runs at most two probes at once", async () => {
  const hosts = [
    host("host-a", { name: "A", kind: "local", enabled: true }),
    host("host-b", { name: "B", kind: "local", enabled: true }),
  ];
  const targets = [
    { hostId: "host-a", provider: "codex" },
    { hostId: "host-a", provider: "agy" },
    { hostId: "host-b", provider: "codex" },
    { hostId: "host-b", provider: "claude-code" },
    { hostId: "host-a", provider: "claude-code" },
    { hostId: "host-b", provider: "agy" },
  ];
  let active = 0;
  let peak = 0;

  const summary = await refreshProviderAuth(USER_ID, hosts, targets, {
    now: 9_000,
    probe: async (_userId, _host, provider) => {
      active += 1;
      peak = Math.max(peak, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 5));
      } finally {
        active -= 1;
      }
      return probe(provider, "available", "authenticated", "1.0.0");
    },
  });

  assert.equal(summary.requested, targets.length);
  assert.equal(summary.results.length, targets.length);
  assert.ok(summary.results.every((entry) => entry.status === "refreshed"));
  assert.ok(peak <= PROVIDER_AUTH_MAX_CONCURRENCY, `peak ${peak}`);
  assert.equal(peak, PROVIDER_AUTH_MAX_CONCURRENCY, "both worker slots should be used");
});

test("one failed probe stays isolated to its target", async () => {
  const hosts = [host("host-a", { name: "A", kind: "local", enabled: true })];
  const summary = await refreshProviderAuth(USER_ID, hosts, [
    { hostId: "host-a", provider: "codex" },
    { hostId: "host-a", provider: "agy" },
    { hostId: "host-a", provider: "claude-code" },
  ], {
    now: 1_000,
    probe: async (_userId, _host, provider) => {
      if (provider === "agy") throw new Error("/home/secret/.codex auth token sk-live");
      return probe(provider, "available", "authenticated", "1.0.0");
    },
  });

  assert.deepEqual(
    summary.results.map((entry) => [entry.provider, entry.status, entry.reason]),
    [
      ["codex", "refreshed", undefined],
      ["agy", "failed", "probe_failed"],
      ["claude-code", "refreshed", undefined],
    ],
  );
  // A thrown probe message must never be copied into the response.
  assert.doesNotMatch(JSON.stringify(summary), /home\/secret|sk-live|auth token/i);
});

test("explicit refresh invalidates each Host before launching probes", async () => {
  const hosts = [
    host("host-a", { name: "A", kind: "local", enabled: true }),
    host("host-b", { name: "B", kind: "ssh", sshTarget: "b@example.test", enabled: true }),
  ];
  const invalidated: string[] = [];
  const probed: string[] = [];

  const summary = await refreshProviderAuth(
    USER_ID,
    hosts,
    [
      { hostId: "host-a", provider: "codex" },
      { hostId: "host-b", provider: "codex" },
      { hostId: "host-a", provider: "agy" },
    ],
    {
      now: 1_000,
      invalidate: (_userId, hostId) => invalidated.push(hostId),
      probe: async (_userId, target, provider) => {
        probed.push(`${target.id}:${provider}`);
        return probe(provider, "available", "authenticated", "1.0.0");
      },
    },
  );

  assert.deepEqual(invalidated, ["host-a", "host-b"]);
  assert.deepEqual(probed.sort(), ["host-a:agy", "host-a:codex", "host-b:codex"]);
  assert.ok(summary.results.every((entry) => entry.status === "refreshed"));
});

test("disabled, foreign and switched-off targets never reach the probe", async () => {
  const hosts = [
    host("host-a", {
      name: "A",
      kind: "local",
      providers: ["codex"],
      enabled: true,
    }),
    host("host-disabled", {
      name: "Disabled",
      kind: "ssh",
      sshTarget: "disabled@example.test",
      enabled: false,
    }),
    host("host-ws", { name: "WS", kind: "ws", wsUrl: "ws://127.0.0.1:1" }),
  ];
  const calls: string[] = [];

  const summary = await refreshProviderAuth(USER_ID, hosts, [
    { hostId: "host-a", provider: "codex" },
    { hostId: "host-a", provider: "agy" },
    { hostId: "host-disabled", provider: "codex" },
    { hostId: "foreign-host", provider: "codex" },
    { hostId: "host-ws", provider: "codex" },
  ], {
    now: 1_000,
    probe: async (_userId, host, provider) => {
      calls.push(`${host.id}:${provider}`);
      return probe(provider, "available", "authenticated", "1.0.0");
    },
  });

  assert.deepEqual(
    summary.results.map((entry) => [entry.hostId, entry.provider, entry.status, entry.reason]),
    [
      ["host-a", "codex", "refreshed", undefined],
      ["host-a", "agy", "skipped", "provider_disabled"],
      ["host-disabled", "codex", "skipped", "disabled"],
      ["foreign-host", "codex", "skipped", "not_found"],
      ["host-ws", "codex", "skipped", "unsupported"],
    ],
  );
  assert.deepEqual(calls, ["host-a:codex"]);
});

test("matrix exposes only the stable error kind, never raw probe text", () => {
  const fixture = host("host-a", { name: "A", kind: "local", enabled: true });
  const matrix = providerAuthMatrix(USER_ID, [fixture], {
    now: 5_000,
    lastProbe: (_userId, _hostId, provider) =>
      probe(provider, "unknown", null, null, {
        probedAt: 1_000,
        expiresAt: 2_000,
        error: "stderr: /home/secret/.codex/auth.json API key sk-live-secret",
        errorKind: "failed",
      }),
  });

  const sensitive = /home\/secret|auth\.json|sk-live|stderr|API key/i;
  assert.doesNotMatch(JSON.stringify(matrix), sensitive);
  for (const group of matrix.groups) {
    for (const row of group.providers) {
      assert.equal(row.stale, true);
      assert.equal(row.errorKind, "failed");
    }
  }
});

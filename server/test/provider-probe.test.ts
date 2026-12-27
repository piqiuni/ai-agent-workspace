import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import test from "node:test";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { prepareServerDist } from "./dist-fixture.ts";

const dataDir = path.join(os.tmpdir(), `codex-hub-provider-probe-test-${crypto.randomUUID()}`);
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;

const distDir = prepareServerDist();
const distModule = (name: string) => pathToFileURL(path.join(distDir, name)).href;
// Loaded by provider-probe.js on first import. Keep the environment path
// whitespace-only so the descriptor and probe exercise the same unsupported case.
process.env.CODEX_HUB_CLAUDE_BIN = " \t ";

test.after(async () => {
  try {
    const { db } = await import(distModule("db.js"));
    db.close();
  } catch {
    /* db may not have been opened */
  }
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
});

type FakeCliOutcome = "found" | "missing" | "timeout";
type FakeLoginOutcome = "authenticated" | "unauthenticated" | "unknown";

/**
 * Fake CLI fixture: returns bounded `--version` and `login status` results
 * without a real CLI.
 */
function fakeCli(outcome: FakeCliOutcome, login: FakeLoginOutcome = "authenticated") {
  return async (
    _config: unknown,
    command: string[],
    _timeoutMs: number,
  ) => {
    if (
      (command[1] === "login" && (command[2] === "status" || command[2] === "--status"))
      || (command[1] === "auth" && command[2] === "status")
    ) {
      if (login === "authenticated") {
        if (command[1] === "auth" && command[3] === "--json") {
          return {
            ok: true,
            stdout: JSON.stringify({ loggedIn: true, email: "fixture@example.test" }) + "\n",
            stderr: "",
            code: 0,
            timedOut: false,
          };
        }
        return {
          ok: true,
          stdout: "Logged in as fixture@example.test\n",
          stderr: "",
          code: 0,
          timedOut: false,
        };
      }
      if (login === "unauthenticated") {
        if (command[1] === "auth" && command[3] === "--json") {
          return {
            ok: true,
            stdout: JSON.stringify({ loggedIn: false }) + "\n",
            stderr: "",
            code: 0,
            timedOut: false,
          };
        }
        return {
          ok: false,
          stdout: "",
          stderr: "Not logged in. Run `codex login`.\n",
          code: 1,
          timedOut: false,
        };
      }
      return { ok: false, stdout: "", stderr: "unexpected CLI output\n", code: 2, timedOut: false };
    }
    if (command[1] === "whoami") {
      return { ok: false, stdout: "", stderr: 'Error: unexpected argument "whoami"\n', code: 2, timedOut: false };
    }
    return {
      ok: outcome === "found",
      stdout: outcome === "found" ? "codex-cli 0.172.0\n" : "",
      stderr: outcome === "missing" ? `spawn ${command[0]} ENOENT` : "",
      code: outcome === "found" ? 0 : null,
      timedOut: outcome === "timeout",
    };
  };
}

function localHost(id: string, userId: string) {
  return {
    id,
    userId,
    config: {
      name: "probe fixture",
      kind: "local",
      codexBin: "codex",
      claudeBin: "claude",
      agyBin: "agy",
    },
    createdAt: 0,
    updatedAt: 0,
  };
}

function sshHost(id: string, userId: string) {
  return {
    ...localHost(id, userId),
    config: {
      name: "SSH probe fixture",
      kind: "ssh",
      sshTarget: "fixture@example.test",
      codexBin: "codex",
      claudeBin: "claude",
      agyBin: "agy",
    },
  };
}

test("provider probe fixture distinguishes found, missing and timeout", async () => {
  const probe = await import(distModule("provider-probe.js"));
  const host = localHost("probe-outcomes", "probe-user");

  const found = await probe.probeProvider("probe-user", host, "codex", {
    now: 1_000,
    runner: fakeCli("found"),
  });
  assert.equal(found.availability, "available");
  assert.equal(found.version, "0.172.0");
  assert.equal(found.loginStatus, "authenticated");
  assert.equal(found.error, null);
  assert.equal(found.errorKind, null);
  assert.equal(found.expiresAt, 1_000 + probe.PROVIDER_PROBE_TTL_MS);

  const missing = await probe.probeProvider("probe-user", host, "claude-code", {
    now: 1_000,
    runner: fakeCli("missing"),
  });
  assert.equal(missing.availability, "missing");
  assert.equal(missing.version, null);
  assert.equal(missing.error, "provider CLI was not found on the host");
  assert.equal(missing.errorKind, "cli-missing");

  const timedOut = await probe.probeProvider("probe-user", host, "agy", {
    now: 1_000,
    runner: fakeCli("timeout"),
  });
  assert.equal(timedOut.availability, "unknown");
  assert.equal(timedOut.version, null);
  assert.equal(timedOut.error, "provider probe timed out");
  assert.equal(timedOut.errorKind, "timeout");

  probe.clearProviderProbes("probe-user", host.id);
});

test("SSH transport startup failures never masquerade as a missing remote CLI", async () => {
  const probe = await import(distModule("provider-probe.js"));

  const transportHost = sshHost("probe-ssh-transport", "probe-user");
  const transport = await probe.probeProvider("probe-user", transportHost, "codex", {
    now: 1_000,
    runner: async () => ({
      ok: false,
      stdout: "",
      stderr: "spawn ssh ENOENT",
      code: null,
      timedOut: false,
    }),
  });
  assert.equal(transport.availability, "unknown");
  assert.equal(transport.error, "SSH transport could not start on the Gateway");
  assert.equal(transport.errorKind, "internal");
  assert.equal(transport.version, null);
  assert.equal(transport.loginStatus, null);
  assert.match(transport.error ?? "", /Gateway/);

  // The same ENOENT shape on a local Host still means the local CLI is absent.
  const localMissing = await probe.probeProvider("probe-user", localHost("probe-local-spawn", "probe-user"), "codex", {
    now: 1_000,
    runner: async () => ({
      ok: false,
      stdout: "",
      stderr: "spawn codex ENOENT",
      code: null,
      timedOut: false,
    }),
  });
  assert.equal(localMissing.availability, "missing");

  // A remote shell that ran but could not find the CLI is a real missing CLI.
  const remoteHost = sshHost("probe-ssh-remote-missing", "probe-user");
  const remoteMissing = await probe.probeProvider("probe-user", remoteHost, "codex", {
    now: 1_000,
    runner: async () => ({
      ok: false,
      stdout: "",
      stderr: "bash: line 1: codex: command not found\n",
      code: 127,
      timedOut: false,
    }),
  });
  assert.equal(remoteMissing.availability, "missing");
  assert.equal(remoteMissing.error, "provider CLI was not found on the host");

  probe.clearProviderProbes("probe-user", transportHost.id);
  probe.clearProviderProbes("probe-user", remoteHost.id);
});

test("SSH missing CLI probes fall back to the login-shell PATH without leaking it", async () => {
  const probe = await import(distModule("provider-probe.js"));
  const host = sshHost("probe-ssh-login-shell", "probe-user");
  const resolvedBinary = "/home/fixture/.local/bin/codex";
  const commands: string[][] = [];

  const value = await probe.probeProvider("probe-user", host, "codex", {
    now: 1_000,
    runner: async (_config: unknown, command: string[], timeoutMs: number) => {
      commands.push(command);
      if (command[0] === "bash" && command[1] === "-lc") {
        assert.equal(
          command[2],
          'p=$(command -v "$1") && printf "__SOVREL_PROVIDER_BINARY__=%s\\n" "$p"',
        );
        assert.equal(command[4], "codex");
        assert.ok(timeoutMs <= 4_000);
        return {
          ok: true,
          stdout: `profile banner\n__SOVREL_PROVIDER_BINARY__=${resolvedBinary}\n`,
          stderr: "",
          code: 0,
          timedOut: false,
        };
      }
      if (command[0] === resolvedBinary && command[1] === "--version") {
        return {
          ok: true,
          stdout: "codex-cli 0.172.0\n",
          stderr: "",
          code: 0,
          timedOut: false,
        };
      }
      if (command[0] === resolvedBinary && command[1] === "login") {
        return {
          ok: true,
          stdout: "Logged in as fixture@example.test\n",
          stderr: "",
          code: 0,
          timedOut: false,
        };
      }
      return {
        ok: false,
        stdout: "",
        stderr: "bash: line 1: codex: command not found\n",
        code: 127,
        timedOut: false,
      };
    },
  });

  assert.deepEqual(commands[0], ["codex", "--version"]);
  assert.deepEqual(commands[1], [
    "bash",
    "-lc",
    'p=$(command -v "$1") && printf "__SOVREL_PROVIDER_BINARY__=%s\\n" "$p"',
    "sovrel-provider-probe",
    "codex",
  ]);
  assert.deepEqual(commands[2], [resolvedBinary, "--version"]);
  assert.deepEqual(commands[3], [resolvedBinary, "login", "status"]);
  assert.equal(value.availability, "available");
  assert.equal(value.version, "0.172.0");
  assert.equal(value.loginStatus, "authenticated");
  assert.doesNotMatch(JSON.stringify(value), /home\/fixture|local\/bin/);
  assert.equal(probe.resolveSshCodexBinary(host, 1_001), resolvedBinary);
  assert.equal(probe.resolveSshCodexBinary(host, value.expiresAt), "codex");
  assert.equal(probe.resolveSshCodexBinary({ ...host, userId: "another-user" }, 1_001), "codex");
  assert.equal(probe.resolveSshCodexBinary({
    ...host, config: { ...host.config, sshTarget: "other.invalid" },
  }, 1_001), "codex");
  assert.equal(probe.resolveSshCodexBinary({
    ...host, config: { ...host.config, codexBin: "/opt/custom/codex" },
  }, 1_001), "/opt/custom/codex");
  probe.clearProviderProbes("probe-user", host.id);
  assert.equal(probe.resolveSshCodexBinary(host, 1_001), "codex");
});

test("a CLI that cannot execute is distinct from a missing binary", async () => {
  const probe = await import(distModule("provider-probe.js"));
  for (const [name, host, result] of [
    [
      "local",
      localHost("probe-local-not-executable", "probe-user"),
      {
        ok: false,
        stdout: "",
        stderr: "spawn codex EACCES /private/fixture/bin/codex",
        code: null,
        timedOut: false,
      },
    ],
    [
      "ssh",
      sshHost("probe-ssh-not-executable", "probe-user"),
      {
        ok: false,
        stdout: "",
        stderr: "bash: line 1: /private/fixture/bin/codex: Permission denied\n",
        code: 126,
        timedOut: false,
      },
    ],
  ] as const) {
    const value = await probe.probeProvider("probe-user", host, "codex", {
      now: 1_000,
      runner: async () => result,
    });
    assert.equal(value.availability, "missing", name);
    assert.equal(value.errorKind, "cli-not-executable", name);
    assert.equal(value.error, "provider CLI is not executable", name);
    assert.doesNotMatch(JSON.stringify(value), /private\/fixture|EACCES|Permission denied/);
    probe.clearProviderProbes("probe-user", host.id);
  }
});

test("SSH authentication and host-key failures keep sanitized probe kinds", async () => {
  const probe = await import(distModule("provider-probe.js"));
  const cases: Array<{
    name: string;
    stderr: string;
    kind: string;
    error: string;
  }> = [
    {
      name: "publickey",
      stderr: "fixture-user@fixture-host: Permission denied (publickey,password).\n",
      kind: "auth-required",
      error: "ssh authentication failed",
    },
    {
      name: "too-many",
      stderr: "Received disconnect: Too many authentication failures\n",
      kind: "auth-required",
      error: "ssh authentication failed",
    },
    {
      name: "host-key",
      stderr: "Host key verification failed.\n",
      kind: "host-key",
      error: "ssh host key verification failed",
    },
    {
      name: "changed",
      stderr: "\u001b[31mWARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\u001b[0m\n",
      kind: "host-key",
      error: "ssh host key verification failed",
    },
  ];

  for (const entry of cases) {
    const host = sshHost(`probe-ssh-${entry.name}`, "probe-user");
    let calls = 0;
    const value = await probe.probeProvider("probe-user", host, "codex", {
      now: 1_000,
      runner: async () => {
        calls += 1;
        return {
          ok: false,
          stdout: "",
          stderr: entry.stderr,
          code: 255,
          timedOut: false,
        };
      },
    });

    assert.equal(value.availability, "unknown");
    assert.equal(value.errorKind, entry.kind);
    assert.equal(value.error, entry.error);
    assert.equal(value.version, null);
    assert.equal(value.loginStatus, null);
    assert.equal(calls, 1, "a rejected SSH session must not trigger a login-status retry");
    // Only the fixed sentence leaves the probe; raw user/host/diagnostic text does not.
    assert.doesNotMatch(
      JSON.stringify(value),
      /fixture-user|fixture-host|publickey|password|REMOTE HOST/i,
      entry.name,
    );
    probe.clearProviderProbes("probe-user", host.id);
  }

  // The failure is cached like any other probe result: no background retry.
  const cachedHost = sshHost("probe-ssh-cached-auth", "probe-user");
  let attempts = 0;
  const first = await probe.probeProvider("probe-user", cachedHost, "codex", {
    now: 1_000,
    runner: async () => {
      attempts += 1;
      return {
        ok: false,
        stdout: "",
        stderr: "Permission denied (publickey).\n",
        code: 255,
        timedOut: false,
      };
    },
  });
  const cached = await probe.probeProvider("probe-user", cachedHost, "codex", {
    now: 2_000,
    runner: async () => {
      attempts += 1;
      return {
        ok: false,
        stdout: "",
        stderr: "Permission denied (publickey).\n",
        code: 255,
        timedOut: false,
      };
    },
  });
  assert.equal(first.errorKind, "auth-required");
  assert.equal(cached.errorKind, "auth-required");
  assert.equal(attempts, 1, "a cached auth failure must not be retried automatically");
  probe.clearProviderProbes("probe-user", cachedHost.id);
});

test("SSH network failures stay unreachable and do not become auth failures", async () => {
  const probe = await import(distModule("provider-probe.js"));
  for (const [name, stderr] of [
    ["refused", "ssh: connect to host fixture port 22: Connection refused\n"],
    ["dns", "ssh: Could not resolve hostname fixture: Name or service not known\n"],
    ["route", "ssh: connect to host fixture port 22: No route to host\n"],
  ] as const) {
    const host = sshHost(`probe-ssh-network-${name}`, "probe-user");
    const value = await probe.probeProvider("probe-user", host, "codex", {
      now: 1_000,
      runner: async () => ({
        ok: false,
        stdout: "",
        stderr,
        code: 255,
        timedOut: false,
      }),
    });
    assert.equal(value.availability, "unknown");
    assert.equal(value.errorKind, "unreachable", name);
    assert.equal(value.error, "host could not be reached", name);
    probe.clearProviderProbes("probe-user", host.id);
  }
});

test("codex login status is classified without leaking raw CLI output", async () => {
  const probe = await import(distModule("provider-probe.js"));
  const cases: Array<[FakeLoginOutcome, string]> = [
    ["authenticated", "authenticated"],
    ["unauthenticated", "unauthenticated"],
    ["unknown", "unknown"],
  ];

  for (const [login, expected] of cases) {
    const host = localHost(`probe-login-${login}`, "probe-user");
    const value = await probe.probeProvider("probe-user", host, "codex", {
      now: 1_000,
      runner: fakeCli("found", login),
    });
    assert.equal(value.availability, "available");
    assert.equal(value.loginStatus, expected);
    assert.deepEqual(Object.keys(value).sort(), [
      "availability",
      "error",
      "errorKind",
      "expiresAt",
      "loginStatus",
      "probedAt",
      "provider",
      "version",
    ]);
    assert.ok(!("stdout" in value) && !("stderr" in value));
    probe.clearProviderProbes("probe-user", host.id);
  }

  const claudeHost = localHost("probe-login-claude", "probe-user");
  const claude = await probe.probeProvider("probe-user", claudeHost, "claude-code", {
    now: 1_000,
    runner: fakeCli("found", "authenticated"),
  });
  assert.equal(claude.loginStatus, "authenticated");
  assert.doesNotMatch(JSON.stringify(claude), /fixture@example\.test/);

  const claudeLoggedOut = await probe.probeProvider("probe-user", claudeHost, "claude-code", {
    now: 1_000,
    force: true,
    runner: fakeCli("found", "unauthenticated"),
  });
  assert.equal(claudeLoggedOut.loginStatus, "unauthenticated");
  probe.clearProviderProbes("probe-user", claudeHost.id);
});

test("an exit 0 does not override a not-logged-in message", async () => {
  const probe = await import(distModule("provider-probe.js"));
  const host = localHost("probe-login-exit-zero", "probe-user");
  const runner = async (_config: unknown, command: string[], _timeoutMs: number) => {
    if (command[1] === "login" && command[2] === "status") {
      // Some CLI versions keep exit 0 while reporting the negative state.
      return {
        ok: true,
        stdout: "Not logged in. Run `codex login`.\n",
        stderr: "",
        code: 0,
        timedOut: false,
      };
    }
    return {
      ok: true,
      stdout: "codex-cli 0.172.0\n",
      stderr: "",
      code: 0,
      timedOut: false,
    };
  };

  const value = await probe.probeProvider("probe-user", host, "codex", {
    now: 1_000,
    runner,
  });
  assert.equal(value.availability, "available");
  assert.equal(value.loginStatus, "unauthenticated");

  const silent = await probe.probeProvider("probe-user", host, "codex", {
    now: 1_000,
    force: true,
    runner: async (_config: unknown, command: string[], _timeoutMs: number) =>
      command[1] === "login"
        ? { ok: true, stdout: "", stderr: "", code: 0, timedOut: false }
        : { ok: true, stdout: "codex-cli 0.172.0\n", stderr: "", code: 0, timedOut: false },
  });
  // A bare exit 0 with no status text is not positive evidence of a login.
  assert.equal(silent.loginStatus, "unknown");
  probe.clearProviderProbes("probe-user", host.id);
});

test("API key configured is authenticated without leaking the key", async () => {
  const probe = await import(distModule("provider-probe.js"));
  const cases: Array<{
    name: string;
    stdout: string;
    stderr?: string;
    code: number;
    expected: "authenticated" | "unauthenticated" | "unknown";
  }> = [
    {
      name: "canonical",
      stdout: "API key configured - sk-live-secret\n",
      code: 0,
      expected: "authenticated",
    },
    {
      name: "dash-prefix",
      stdout: "- API key configured - sk-live-secret\n",
      code: 0,
      expected: "authenticated",
    },
    {
      name: "mixed-case",
      stdout: "aPi KeY CoNfIgUrEd\n",
      code: 0,
      expected: "authenticated",
    },
    {
      name: "stderr",
      stdout: "",
      stderr: "API key configured - sk-live-secret\n",
      code: 0,
      expected: "authenticated",
    },
    {
      name: "logged-in",
      stdout: "Logged in as fixture@example.test\n",
      code: 0,
      expected: "authenticated",
    },
    {
      name: "not-logged-in-exit-zero",
      stdout: "Not logged in. Run `codex login`.\n",
      code: 0,
      expected: "unauthenticated",
    },
    {
      name: "not-logged-in-exit-one",
      stdout: "",
      stderr: "Not logged in. Run `codex login`.\n",
      code: 1,
      expected: "unauthenticated",
    },
    {
      name: "silent-exit-zero",
      stdout: "",
      code: 0,
      expected: "unknown",
    },
    {
      name: "silent-exit-one",
      stdout: "",
      code: 1,
      expected: "unknown",
    },
    {
      name: "api-key-nonzero-exit",
      stdout: "API key configured - sk-live-secret\n",
      code: 1,
      expected: "unknown",
    },
  ];

  for (const entry of cases) {
    const host = localHost(`probe-login-${entry.name}`, "probe-user");
    const runner = async (_config: unknown, command: string[], _timeoutMs: number) => {
      if (command[1] === "login" && command[2] === "status") {
        return {
          ok: entry.code === 0,
          stdout: entry.stdout,
          stderr: entry.stderr ?? "",
          code: entry.code,
          timedOut: false,
        };
      }
      return {
        ok: true,
        stdout: "codex-cli 0.172.0\n",
        stderr: "",
        code: 0,
        timedOut: false,
      };
    };

    const value = await probe.probeProvider("probe-user", host, "codex", {
      now: 1_000,
      runner,
    });
    assert.equal(value.availability, "available");
    assert.equal(value.loginStatus, entry.expected, entry.name);
    // Only the enum leaves the probe: no raw stdout/stderr or key fragment.
    const serialized = JSON.stringify(value);
    assert.doesNotMatch(serialized, /sk-|api key|logged in|not logged in/i, entry.name);
    probe.clearProviderProbes("probe-user", host.id);
  }
});

test("provider probe cache is reused until it expires and descriptors surface it", async () => {
  const probe = await import(distModule("provider-probe.js"));
  const providers = await import(distModule("providers.js"));
  const host = localHost("probe-cache", "probe-user");
  const now = Date.now();
  let calls = 0;
  const runner = async (_config: unknown, command: string[], _timeoutMs: number) => {
    calls += 1;
    return fakeCli("found")(undefined, command, 0);
  };

  const first = await probe.probeHostProviders("probe-user", host, { now, runner });
  assert.equal(first.length, 3);
  assert.equal(calls, 6, "each available CLI runs bounded version + auth status commands");

  const cached = probe.cachedProviderProbe("probe-user", host.id, "codex", now + 1_000);
  assert.equal(cached?.availability, "available");
  assert.equal(cached?.loginStatus, "authenticated");
  assert.equal(cached?.probedAt, now);

  const reused = await probe.probeHostProviders("probe-user", host, { now: now + 1_000, runner });
  assert.equal(reused[0]?.probedAt, now);
  assert.equal(calls, 6, "a read inside the cache window must not launch another probe");

  // The passive matrix needs the last known result even after it goes stale.
  const latest = probe.latestProviderProbe("probe-user", host.id, "codex");
  assert.equal(latest?.probedAt, now);
  assert.equal(probe.cachedProviderProbe("probe-user", host.id, "codex", now + probe.PROVIDER_PROBE_TTL_MS + 1), null);

  const descriptor = providers.providerCapabilityDescriptor(host, "codex");
  assert.equal(descriptor.probe?.availability, "available");
  assert.equal(descriptor.probe?.version, "0.172.0");
  assert.equal(descriptor.probe?.loginStatus, "authenticated");

  await probe.probeHostProviders("probe-user", host, {
    now: now + probe.PROVIDER_PROBE_TTL_MS + 1,
    runner,
    force: true,
  });
  assert.equal(calls, 12, "an explicit probe refreshes all three entries");

  probe.clearProviderProbes("probe-user", host.id);
  assert.equal(probe.cachedProviderProbe("probe-user", host.id, "codex", now + 1_000), null);
});

test("a Host configuration change does not reuse an in-flight probe", async () => {
  const probe = await import(distModule("provider-probe.js"));
  const host = localHost("probe-in-flight", "probe-user");
  let releaseLogin: (() => void) | null = null;
  const slowLogin = new Promise<{
    ok: boolean;
    stdout: string;
    stderr: string;
    code: number | null;
    timedOut: boolean;
  }>((resolve) => {
    releaseLogin = () =>
      resolve({ ok: false, stdout: "", stderr: "Not logged in.\n", code: 1, timedOut: false });
  });
  const slowRunner = async (_config: unknown, command: string[], _timeoutMs: number) => {
    if (command[1] === "login") return slowLogin;
    return { ok: true, stdout: "codex-cli 0.1.0\n", stderr: "", code: 0, timedOut: false };
  };
  const first = probe.probeProvider("probe-user", host, "codex", {
    now: 1_000,
    runner: slowRunner,
  });

  // Editing the Host empties the cache and advances the probe epoch while the
  // old subprocess is still waiting for its login-status command.
  probe.clearProviderProbes("probe-user", host.id);

  const fastRunner = async (_config: unknown, command: string[], _timeoutMs: number) =>
    command[1] === "login"
      ? { ok: true, stdout: "Logged in\n", stderr: "", code: 0, timedOut: false }
      : { ok: true, stdout: "codex-cli 9.9.9\n", stderr: "", code: 0, timedOut: false };
  const second = await probe.probeProvider("probe-user", host, "codex", {
    now: 2_000,
    runner: fastRunner,
  });
  assert.equal(second.version, "9.9.9");
  assert.equal(second.loginStatus, "authenticated");

  releaseLogin?.();
  const stale = await first;
  assert.equal(stale.version, "0.1.0");
  assert.equal(stale.loginStatus, "unauthenticated");
  // The stale probe must not overwrite the result cached for the new config.
  const cached = probe.cachedProviderProbe("probe-user", host.id, "codex", 2_000);
  assert.equal(cached?.version, "9.9.9");
  assert.equal(cached?.loginStatus, "authenticated");
  probe.clearProviderProbes("probe-user", host.id);
});

test("provider probe reports unsupported without launching on other Host kinds", async () => {
  const probe = await import(distModule("provider-probe.js"));
  const host = {
    id: "probe-ws",
    userId: "probe-user",
    config: { name: "probe ws", kind: "ws", wsUrl: "ws://127.0.0.1:1" },
    createdAt: 0,
    updatedAt: 0,
  };
  let calls = 0;
  const runner = async () => {
    calls += 1;
    return fakeCli("found")(undefined, ["codex"], 0);
  };

  const probes = await probe.probeHostProviders("probe-user", host, { now: 1_000, runner });
  assert.equal(calls, 0);
  assert.ok(probes.every((entry) => entry.availability === "unsupported"));
  assert.ok(probes.every((entry) => entry.version === null));
  assert.ok(probes.every((entry) => entry.loginStatus === null));

  probe.clearProviderProbes("probe-user", host.id);
});

test("provider probe treats whitespace-only Claude binaries as unsupported without spawning", async () => {
  const probe = await import(distModule("provider-probe.js"));
  const providers = await import(distModule("providers.js"));
  let calls = 0;
  const commands: string[][] = [];
  const runner = async (_config: unknown, command: string[], _timeoutMs: number) => {
    calls += 1;
    commands.push(command);
    return fakeCli("found")(undefined, command, 0);
  };

  const explicit = localHost("probe-explicit-blank", "probe-user");
  explicit.config.claudeBin = " \t ";
  assert.equal(
    providers.providerCapabilityDescriptor(explicit, "claude-code").capabilities.terminal,
    "unsupported",
  );
  const explicitProbe = await probe.probeProvider("probe-user", explicit, "claude-code", {
    now: 1_000,
    runner,
  });
  assert.equal(explicitProbe.availability, "unsupported");
  assert.equal(explicitProbe.error, "provider CLI is not configured for this Host");

  const inherited = localHost("probe-env-blank", "probe-user");
  delete inherited.config.claudeBin;
  assert.equal(
    providers.providerCapabilityDescriptor(inherited, "claude-code").capabilities.terminal,
    "unsupported",
  );
  const inheritedProbe = await probe.probeProvider("probe-user", inherited, "claude-code", {
    now: 1_000,
    runner,
  });
  assert.equal(inheritedProbe.availability, "unsupported");
  assert.equal(inheritedProbe.error, "provider CLI is not configured for this Host");
  assert.equal(calls, 0, "a whitespace-only binary must not reach the runner");

  const configured = localHost("probe-trimmed-binary", "probe-user");
  configured.config.claudeBin = "  /fixture/claude  ";
  const configuredProbe = await probe.probeProvider("probe-user", configured, "claude-code", {
    now: 1_000,
    runner,
  });
  assert.equal(configuredProbe.availability, "available");
  assert.deepEqual(commands, [
    ["/fixture/claude", "--version"],
    ["/fixture/claude", "auth", "status", "--json"],
  ]);

  for (const host of [explicit, inherited, configured]) {
    probe.clearProviderProbes("probe-user", host.id);
  }
});

test("local Codex probe launches the resolved absolute binary", async () => {
  const probe = await import(distModule("provider-probe.js"));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "probe-resolved-bin-"));
  const binName = process.platform === "win32" ? "codex.exe" : "codex";
  const stub = (directory: string): string => {
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, binName);
    fs.writeFileSync(file, "");
    if (process.platform !== "win32") fs.chmodSync(file, 0o755);
    return file;
  };
  const previous = {
    PATH: process.env.PATH,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    APPDATA: process.env.APPDATA,
    USERPROFILE: process.env.USERPROFILE,
    ProgramFiles: process.env.ProgramFiles,
  };
  const restore = (): void => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  };

  try {
    let expected: string;
    if (process.platform === "win32") {
      // The install-started Gateway only has npm's .cmd shims on PATH.
      const npm = path.join(root, "npm");
      fs.mkdirSync(npm, { recursive: true });
      fs.writeFileSync(path.join(npm, "codex.cmd"), "");
      process.env.PATH = npm;
      process.env.LOCALAPPDATA = path.join(root, "local");
      process.env.APPDATA = path.join(root, "roaming");
      process.env.USERPROFILE = path.join(root, "profile");
      process.env.ProgramFiles = path.join(root, "program-files");
      expected = stub(path.join(root, "local", "Microsoft", "WindowsApps"));
    } else {
      expected = stub(path.join(root, "bin"));
      process.env.PATH = path.join(root, "bin");
    }

    const commands: string[][] = [];
    const host = localHost("probe-resolved-binary", "probe-user");
    const value = await probe.probeProvider("probe-user", host, "codex", {
      now: 1_000,
      runner: async (_config: unknown, command: string[], timeoutMs: number) => {
        commands.push(command);
        return fakeCli("found")(undefined, command, timeoutMs);
      },
    });
    assert.equal(value.availability, "available");
    assert.ok(commands.length >= 2);
    assert.ok(commands.every((command) => command[0] === expected));
    probe.clearProviderProbes("probe-user", host.id);
  } finally {
    restore();
  }
});

test("local Host auto-sniffs claude and agy from standard user install paths when unconfigured", async () => {
  const probe = await import(distModule("provider-probe.js"));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "probe-autosniff-"));
  const isWin = process.platform === "win32";
  const makeStub = (dir: string, filename: string): string => {
    fs.mkdirSync(dir, { recursive: true });
    const full = path.join(dir, filename);
    fs.writeFileSync(full, "");
    if (!isWin) fs.chmodSync(full, 0o755);
    return full;
  };

  const previous = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    APPDATA: process.env.APPDATA,
    CODEX_HUB_CLAUDE_BIN: process.env.CODEX_HUB_CLAUDE_BIN,
    CODEX_HUB_AGY_BIN: process.env.CODEX_HUB_AGY_BIN,
  };

  const restore = (): void => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  };

  try {
    const emptyPath = path.join(root, "empty-path");
    fs.mkdirSync(emptyPath, { recursive: true });
    process.env.PATH = emptyPath;
    process.env.HOME = path.join(root, "home");
    process.env.USERPROFILE = path.join(root, "home");
    process.env.LOCALAPPDATA = path.join(root, "local");
    process.env.APPDATA = path.join(root, "roaming");
    delete process.env.CODEX_HUB_CLAUDE_BIN;
    delete process.env.CODEX_HUB_AGY_BIN;

    const expectedClaude = isWin
      ? makeStub(path.join(root, "home", ".local", "bin"), "claude.exe")
      : makeStub(path.join(root, "home", ".local", "bin"), "claude");
    const expectedAgy = isWin
      ? makeStub(path.join(root, "local", "agy", "bin"), "agy.exe")
      : makeStub(path.join(root, "home", ".local", "bin"), "agy");

    const host = {
      id: "probe-autosniff-local",
      userId: "probe-user",
      config: { name: "local unconfigured", kind: "local" },
      createdAt: 0,
      updatedAt: 0,
    };

    const commands: string[][] = [];
    const runner = async (_config: unknown, command: string[], _timeoutMs: number) => {
      commands.push(command);
      if (command[0] === expectedClaude) {
        return { ok: true, stdout: "2.1.138 (Claude Code)\n", stderr: "", code: 0, timedOut: false };
      }
      if (command[0] === expectedAgy) {
        return { ok: true, stdout: "1.5.25\n", stderr: "", code: 0, timedOut: false };
      }
      return { ok: false, stdout: "", stderr: "ENOENT", code: null, timedOut: false };
    };

    const claude = await probe.probeProvider("probe-user", host, "claude-code", {
      now: 1_000,
      runner,
    });
    assert.equal(claude.availability, "available");
    assert.equal(claude.version, "2.1.138");

    const agy = await probe.probeProvider("probe-user", host, "agy", {
      now: 1_000,
      runner,
    });
    assert.equal(agy.availability, "available");
    assert.equal(agy.version, "1.5.25");

    assert.ok(commands.some((cmd) => cmd[0] === expectedClaude && cmd[1] === "--version"));
    assert.ok(commands.some((cmd) => cmd[0] === expectedAgy && cmd[1] === "--version"));

    // SSH host must never auto-sniff Gateway-local disk binaries, while probing
    // default remote binary names over SSH PATH bootstrap unless explicitly blanked.
    const sshUnconfigured = {
      id: "probe-autosniff-ssh",
      userId: "probe-user",
      config: { name: "ssh unconfigured", kind: "ssh", sshTarget: "fixture@example.test" },
      createdAt: 0,
      updatedAt: 0,
    };
    const beforeSshIdx = commands.length;
    const sshClaude = await probe.probeProvider("probe-user", sshUnconfigured, "claude-code", {
      now: 1_000,
      runner,
    });
    const sshCommands = commands.slice(beforeSshIdx);
    assert.equal(sshClaude.availability, "missing");
    assert.equal(sshClaude.errorKind, "cli-missing");
    assert.ok(
      sshCommands.some((cmd) => cmd[0] === "claude" && cmd[1] === "--version"),
      "SSH host should probe remote `claude` on PATH instead of skipping",
    );
    assert.ok(
      !sshCommands.some((cmd) => cmd[0] === expectedClaude),
      "SSH host must never probe Gateway-local claude binary",
    );

    const sshOptOut = {
      id: "probe-optout-ssh",
      userId: "probe-user",
      config: {
        name: "ssh opt-out",
        kind: "ssh",
        sshTarget: "fixture@example.test",
        claudeBin: " \t ",
      },
      createdAt: 0,
      updatedAt: 0,
    };
    const callsBeforeOptOut = commands.length;
    const sshOptOutClaude = await probe.probeProvider("probe-user", sshOptOut, "claude-code", {
      now: 1_000,
      runner,
    });
    assert.equal(sshOptOutClaude.availability, "unsupported");
    assert.equal(sshOptOutClaude.errorKind, "not-configured");
    assert.equal(commands.length, callsBeforeOptOut);

    probe.clearProviderProbes("probe-user", host.id);
    probe.clearProviderProbes("probe-user", sshUnconfigured.id);
    probe.clearProviderProbes("probe-user", sshOptOut.id);
  } finally {
    restore();
  }
});

test("Claude and AGY local fallback auth markers detect authenticated vs unauthenticated without leaking secrets", async () => {
  const probe = await import(distModule("provider-probe.js"));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "probe-local-auth-markers-"));
  const home = path.join(root, "home");
  const localAppData = path.join(root, "local");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });

  const unsupportedAuthRunner = async (_config: unknown, command: string[]) => {
    if (command[1] === "--version") {
      return { ok: true, stdout: "2.1.138\n", stderr: "", code: 0, timedOut: false };
    }
    return {
      ok: false,
      stdout: "",
      stderr: `Error: unexpected argument "${command[1]}"\n`,
      code: 2,
      timedOut: false,
    };
  };

  try {
    const host = localHost("probe-markers", "probe-user");
    const emptyEnv = { HOME: home, USERPROFILE: home, LOCALAPPDATA: localAppData };

    const claudeUnauth = await probe.probeProvider("probe-user", host, "claude-code", {
      now: 1_000,
      force: true,
      runner: unsupportedAuthRunner,
      envMap: emptyEnv,
    });
    assert.equal(claudeUnauth.loginStatus, "unauthenticated");

    const agyUnauth = await probe.probeProvider("probe-user", host, "agy", {
      now: 1_000,
      force: true,
      runner: unsupportedAuthRunner,
      envMap: emptyEnv,
    });
    assert.equal(agyUnauth.loginStatus, "unauthenticated");

    // Create Claude credentials marker (value must never leak).
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".claude", ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-secret-token" } }),
    );
    const claudeAuth = await probe.probeProvider("probe-user", host, "claude-code", {
      now: 2_000,
      force: true,
      runner: unsupportedAuthRunner,
      envMap: emptyEnv,
    });
    assert.equal(claudeAuth.loginStatus, "authenticated");
    assert.doesNotMatch(JSON.stringify(claudeAuth), /sk-ant-secret-token/);

    // Create AGY state marker under ~/.gemini (file content never read or leaked).
    fs.mkdirSync(path.join(home, ".gemini"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".gemini", "oauth_creds.json"),
      JSON.stringify({ refresh_token: "ya29.secret-agy-token" }),
    );
    const agyAuth = await probe.probeProvider("probe-user", host, "agy", {
      now: 2_000,
      force: true,
      runner: unsupportedAuthRunner,
      envMap: emptyEnv,
    });
    assert.equal(agyAuth.loginStatus, "authenticated");
    assert.doesNotMatch(JSON.stringify(agyAuth), /ya29\.secret-agy-token/);

    // Env API key fallback also works for Claude.
    fs.rmSync(path.join(home, ".claude"), { recursive: true, force: true });
    const claudeEnvKey = await probe.probeProvider("probe-user", host, "claude-code", {
      now: 3_000,
      force: true,
      runner: unsupportedAuthRunner,
      envMap: { ...emptyEnv, ANTHROPIC_API_KEY: "sk-ant-env-secret" },
    });
    assert.equal(claudeEnvKey.loginStatus, "authenticated");
    assert.doesNotMatch(JSON.stringify(claudeEnvKey), /sk-ant-env-secret/);

    probe.clearProviderProbes("probe-user", host.id);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("provider probe results persist in SQLite across memory resets and refresh stale rows in background", async () => {
  const probe = await import(distModule("provider-probe.js"));
  const host = localHost("probe-sqlite-persist", "probe-user");

  const initial = await probe.probeProvider("probe-user", host, "claude-code", {
    now: 10_000,
    force: true,
    runner: fakeCli("found", "authenticated"),
  });
  assert.equal(initial.availability, "available");
  assert.equal(initial.loginStatus, "authenticated");

  // Simulate a Gateway restart by wiping all in-memory probe caches.
  probe.resetInMemoryProviderProbeCacheForTests();

  const hydratedLatest = probe.latestProviderProbe("probe-user", host.id, "claude-code");
  assert.equal(hydratedLatest?.availability, "available");
  assert.equal(hydratedLatest?.loginStatus, "authenticated");
  assert.equal(hydratedLatest?.probedAt, 10_000);

  // Stale persisted entry returns immediately on non-force probe while refreshing asynchronously.
  let backgroundCalls = 0;
  let releaseRefresh!: () => void;
  const refreshGate = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  const staleNow = 10_000 + probe.PROVIDER_PROBE_TTL_MS + 5_000;
  const immediate = await probe.probeProvider("probe-user", host, "claude-code", {
    now: staleNow,
    force: false,
    runner: async (_config, command) => {
      backgroundCalls += 1;
      await refreshGate;
      if (command[1] === "auth") {
        return {
          ok: true,
          stdout: JSON.stringify({ loggedIn: false }) + "\n",
          stderr: "",
          code: 0,
          timedOut: false,
        };
      }
      return { ok: true, stdout: "2.2.0\n", stderr: "", code: 0, timedOut: false };
    },
  });
  assert.equal(immediate.probedAt, 10_000, "stale persisted probe should return immediately");
  assert.equal(immediate.loginStatus, "authenticated");
  assert.equal(backgroundCalls, 1, "stale persisted probe should trigger background refresh");

  releaseRefresh();
  await new Promise((resolve) => setTimeout(resolve, 30));

  const refreshed = probe.latestProviderProbe("probe-user", host.id, "claude-code");
  assert.equal(refreshed?.version, "2.2.0");
  assert.equal(refreshed?.loginStatus, "unauthenticated");

  probe.clearProviderProbes("probe-user", host.id);
  probe.resetInMemoryProviderProbeCacheForTests();
  assert.equal(probe.latestProviderProbe("probe-user", host.id, "claude-code"), null);
});

test("a slow Host CLI fixture times out without blocking another Host's probe", async () => {
  const probe = await import(distModule("provider-probe.js"));
  const slowHost = localHost("probe-slow-overall", "probe-user");
  const fastHost = localHost("probe-fast-overall", "probe-user");
  let aborted = false;
  const neverRunner = (
    _config: unknown,
    _command: string[],
    _timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; stdout: string; stderr: string; code: number | null; timedOut: boolean }> =>
    new Promise(() => {
      signal?.addEventListener("abort", () => {
        aborted = true;
      });
    });
  const finished: string[] = [];
  const slowTask = probe
    .probeProvider("probe-user", slowHost, "codex", {
      now: 10_000,
      overallTimeoutMs: 40,
      runner: neverRunner,
    })
    .then((value) => {
      finished.push("slow");
      return value;
    });
  const fastTask = probe
    .probeProvider("probe-user", fastHost, "codex", {
      now: 10_000,
      runner: fakeCli("found"),
    })
    .then((value) => {
      finished.push("fast");
      return value;
    });

  const [slow, fast] = await Promise.all([slowTask, fastTask]);
  assert.deepEqual(finished, ["fast", "slow"]);
  assert.equal(fast.availability, "available");
  assert.equal(fast.loginStatus, "authenticated");
  assert.equal(slow.availability, "unknown");
  assert.equal(slow.errorKind, "timeout");
  assert.equal(slow.error, "provider probe timed out");
  assert.ok(slow.expiresAt > 10_000, "timed-out probes should retry after a short cache window");
  assert.equal(aborted, true, "the overall timeout should abort the underlying probe signal");

  probe.clearProviderProbes("probe-user", slowHost.id);
  probe.clearProviderProbes("probe-user", fastHost.id);
});

test("AGY 1.6.4 login --status accurately reports authenticated/unauthenticated on local and SSH without leaking identity", async () => {
  const probe = await import(distModule("provider-probe.js"));

  const agy164Runner = (mode: "signed-in" | "signed-out" | "signed-out-bare" | "legacy-flag") => {
    const commands: string[][] = [];
    const runner = async (_config: unknown, command: string[]) => {
      commands.push(command);
      const args = command[0] === "env" ? command.slice(2) : command;
      if (args[1] === "--version") {
        return { ok: true, stdout: "1.6.4\n", stderr: "", code: 0, timedOut: false };
      }
      if (args[1] === "login" && args[2] === "--status") {
        if (mode === "signed-in") {
          return {
            ok: true,
            stdout: "Signed in as fixture-agy@example.test (Google OAuth).\n",
            stderr: "",
            code: 0,
            timedOut: false,
          };
        }
        if (mode === "signed-out") {
          return {
            ok: false,
            stdout: "Not signed in.\n",
            stderr: "",
            code: 1,
            timedOut: false,
          };
        }
        if (mode === "signed-out-bare") {
          return { ok: false, stdout: "", stderr: "", code: 1, timedOut: false };
        }
        return {
          ok: false,
          stdout: "",
          stderr: "flag provided but not defined: -status\n",
          code: 2,
          timedOut: false,
        };
      }
      if (args[1] === "auth" && args[2] === "status") {
        return {
          ok: false,
          stdout: "",
          stderr: 'Error: unexpected argument "auth".\n',
          code: 2,
          timedOut: false,
        };
      }
      if (args[1] === "whoami") {
        return {
          ok: mode === "legacy-flag",
          stdout: mode === "legacy-flag" ? "legacy-fixture@example.test\n" : "",
          stderr: mode === "legacy-flag" ? "" : 'Error: unexpected argument "whoami".\n',
          code: mode === "legacy-flag" ? 0 : 2,
          timedOut: false,
        };
      }
      return { ok: false, stdout: "", stderr: "unexpected", code: 2, timedOut: false };
    };
    return { commands, runner };
  };

  for (const host of [
    localHost("probe-agy-164-local", "probe-user"),
    sshHost("probe-agy-164-ssh", "probe-user"),
  ]) {
    const signedIn = agy164Runner("signed-in");
    const okRes = await probe.probeProvider("probe-user", host, "agy", {
      now: 10_000,
      force: true,
      runner: signedIn.runner,
    });
    assert.equal(okRes.availability, "available");
    assert.equal(okRes.version, "1.6.4");
    assert.equal(okRes.loginStatus, "authenticated");
    assert.equal(signedIn.commands.length, 2, "AGY 1.6.4 should succeed via --version + login --status only");
    assert.deepEqual(
      signedIn.commands[1]?.[0] === "env"
        ? signedIn.commands[1].slice(3)
        : signedIn.commands[1]?.slice(1),
      ["login", "--status"],
    );
    assert.doesNotMatch(JSON.stringify(okRes), /fixture-agy@example\.test|Google OAuth/i);

    const signedOut = agy164Runner("signed-out");
    const outRes = await probe.probeProvider("probe-user", host, "agy", {
      now: 11_000,
      force: true,
      runner: signedOut.runner,
    });
    assert.equal(outRes.availability, "available");
    assert.equal(outRes.loginStatus, "unauthenticated");
    assert.equal(signedOut.commands.length, 2, "explicit unauthenticated exit must not fall back to stale markers");

    const bareOut = agy164Runner("signed-out-bare");
    const bareRes = await probe.probeProvider("probe-user", host, "agy", {
      now: 12_000,
      force: true,
      runner: bareOut.runner,
    });
    assert.equal(bareRes.loginStatus, "unauthenticated");

    const legacy = agy164Runner("legacy-flag");
    const legacyRes = await probe.probeProvider("probe-user", host, "agy", {
      now: 13_000,
      force: true,
      runner: legacy.runner,
    });
    assert.equal(legacyRes.loginStatus, "authenticated", "older AGY without --status falls back to whoami");
    assert.doesNotMatch(JSON.stringify(legacyRes), /legacy-fixture@example\.test/);

    probe.clearProviderProbes("probe-user", host.id);
  }
});
